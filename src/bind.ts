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

import type { Advisory, Builtin, Codec, ColumnOrigin, Domain, Duration, FixedDuration, NodePath, SourceMapEntry, TableInfo } from "../spec/contracts.ts";
import { BUILTIN_BIND, builtinKeyEffect, hasBuiltin } from "./builtins.ts";
import { advisoryFixFor } from "./advisory-fixes.ts";
import { attachErrorLocation, ChdfError, fail, fixFor, nearest, notYet } from "./errors.ts";
import { allowedCalls, catalogDictionaries, catalogServerVersion, checkFunction, ident, resolveDictionary, serverFunctions, typeText, versionAtLeast, type Functions, type ParsedServerVersion, type ResolvedDictionary } from "./classify.ts";
import { Ex, INSTANT, ORDERED, Placeholder, RANKED, bucketRt, checkDictLookup, concat, concatWs, count, noNaN, nodeType, nthValue, ranking, rawFrom, serverCall, stringTest, when, widenedType, windowFunnel, type Grain, type Node } from "./expr.ts";
import { GEO_OPS, checkGeoArgRt, geoRejectsNullable } from "./geo-ops.ts";
import { checkCausalPlan, scanInfoFrom } from "./causal.ts";
import { argByNonUnique, asofPicksUnique, atMostOneRow, ledgerOf, limitByTotal, limitTotal, meets, picksUnique, type Proof } from "./evidence.ts";
import { INSPECT, branchPathOf, dedupeAdvisories, formatCompiledSummary } from "./format.ts";
import { DECLARED, Fr, after, factsOf, isInternalBoundLimit, listed, proofOf, runWithBinderLocation } from "./frame.ts";
import { bareKeyCol, extractRefs } from "./infer.ts";
import { catalogSources, described, observed, scanOrigins, stepOrigins } from "./info.ts";
import { typeOf } from "./load.ts";
import { canonicalText, type Named, type PlanNode, type SortKey } from "./plan.ts";
import { RULES, rewrite, testing } from "./rewrite.ts";
import { derivedRoleAdvisories, isWithTotalsUnion, report, type Facts } from "./roles.ts";
import { ROOT_PLACE, freezeParam, getInlineHexCols, isApart, keep, mentions, placePath, print, quote, rawQuerySourceKey, rollupOmittedOf, sidesOf, slotType, sourceKey, sourceMetaOf, stepPlace, type Bound, type BoundParam, type Col, type Compiled, type CompiledCheck, type ParamInfo, type PendingCheckSpec, type Place, type PrintCapture, type ResolvedDict, type Seen, type SourceMeta, type UserParam } from "./sql.ts";
import { ANY, BOOL, castOneSide, comparable, fullKeyType, irTypeText, isNumeric, joinKeys, nullable, sqlTypeText, t, temporalCastRefusal, tupleHasNullable, unionColType, zoneOf, type RType } from "./types.ts";
import { canonical, canonicalizeInlineRows, compareCanonical, compileSafeRegex, type Canonical, type InlineColSpec } from "./value.ts";
import cells from "../spec/data/cells.json" with { type: "json" };

// ---- what is built and not compiled yet ------------------------------------------
//
// The builders make more than the compiler lowers (issue #26: the whole builder
// surface; the lowerings arrive with the packages that verify each on the engine).
// Before anything else the plan is read once for a node, an operator, a kernel or
// an option that has no lowering, and the first one found refuses by name. So
// `sql()` on such a plan is E-CAPABILITY, never SQL that means something else,
// and never half of it.

/** The node kinds with a lowering. */
const LOWERED = /^(scan|view|inline|rawQuery|filter|project|drop|rename|aggregate|distinct|sort|limit|limitBy|annotate|expect|join|asofJoin|union|latestBy|explode|unpivot|col|param|lit|relativeTime|unary|bin|decimalDiv|cast|as|in|inSubquery|case|at|dictGet|subquery|lambda|var|agg|shift|call|aggCall|raw|geo)$/;
const DAY = 86_400_000_000_000n;
const INT64_MAX = 9_223_372_036_854_775_807n;
const INT128_MAX = (1n << 127n) - 1n;
const durationText = (d: Duration): string => (d.kind === "calendar" ? `${d.months}mo` : `${d.ns}ns`);
/** The kernels the printer lowers (`#agg` in sql.ts). Which of their combinations compile is data: the cells below. */
const KERNELS = /^(count|sum|mean|min|max|nunique|std|var|cov|corr|quantile|quantiles|topK|windowFunnel|wavg|first|last|argMax|argMin|groupArray|groupUniqArray|stringAgg|any|anyLast|ewm|rowNumber|rank|denseRank|ntile|percentRank|cumeDist|nthValue)$/;
/** The options a lowered kernel may carry (including `approx` on nunique/quantile/quantiles, S11, `sep` on stringAgg, `ps`/`loadFactor`/`window`/`mode`). */
const OPTIONS = /^(p|ps|ddof|minCount|n|loadFactor|window|mode|sep|orderBy|halflife|approx)$/;
/**
 * The established cells of scope `none` (spec §5.3): `ok`, or an error with its code, from spec/data/cells.json, which is generated
 * from reductions.json. A reduction whose cell is not established refuses by name, whatever the printer could write, until a run of
 * tools/reductions.ts on the reference servers establishes it.
 */
const CELLS: ReadonlyMap<string, unknown> = new Map(Object.entries(cells));
let establishing = false;
/**
 * `run` with every cell of a lowered kernel taken as `ok`: what tools/reductions.ts runs a cell under, to establish it. Not
 * public surface.
 */
export function establish<T>(run: () => T): T {
  const was = establishing;
  establishing = true;
  try {
    return run();
  } finally {
    establishing = was;
  }
}

/** Why a reduction does not compile, or nothing: its kernel has no lowering, its cell is not `ok`, or it carries an option with none. */
function reduction(node: { kernel?: string; where?: unknown; distinct?: boolean; options?: { orderBy?: readonly SortKey[] } }, uniqueOrdered?: ReadonlySet<Node>): string | undefined {
  if (!KERNELS.test(node.kernel!)) return `${node.kernel}()`;
  if (ORDERED.test(node.kernel!) && !uniqueOrdered?.has(node as Node)) {
    const keys = node.options!.orderBy;
    // A builder writes the order into the plan, the frame's event time and tie-break where none is given (spec §8.5). A plan that
    // arrived as data with none says nothing of its order, and a role writes no SQL, so the frame's roles do not supply one.
    if (!keys?.length) fail("E-ORDER", `${node.kernel}() in this plan has no orderBy (builders materialize eventTime and tieBreakSeq into the plan; S1, spec §8.5).`, { suggestion: "Pass orderBy explicitly, or rebuild the plan using frame builders." });
  }
  const combinators = [...(node.where ? ["where"] : []), ...(node.distinct ? ["distinct"] : [])];
  const result = establishing ? "ok" : CELLS.get(`${node.kernel} [${combinators.join(", ")}]`);
  if (result === undefined) return `${node.kernel}()${combinators.length ? ` with ${combinators.join(" and ")}` : ""} (unverified cell in reductions.json)`;
  if (result !== "ok") {
    const code = (result as { error?: string }).error;
    return code ? fail(code as "E-COMBO", `${node.kernel}() cannot be combined with ${combinators.join(" and ")} (spec §5.3).`) : `${node.kernel}()`;
  }
  const option = Object.keys(node.options!).find((name) => !OPTIONS.test(name));
  return option && `${node.kernel}({ ${option} })`;
}
/** The verb or operator a user wrote, where the node does not carry its name. */
const WRITTEN: Readonly<Record<string, string>> = { annotate: "withRoles" };
const written = (name: string): string => `${Object.hasOwn(WRITTEN, name) ? WRITTEN[name] : name}()`;

const chainLengths = new WeakMap<PlanNode, number>();
/** Length of a chain down its source/left/inputs[0] spine, memoized for O(1) amortized reuse across shared DAGs. */
function chainLength(root: PlanNode): number {
  const cached = chainLengths.get(root);
  if (cached !== undefined) return cached;
  const nodes: PlanNode[] = [];
  let cur: PlanNode | undefined = root;
  let base = 0;
  while (cur) {
    const known = chainLengths.get(cur);
    if (known !== undefined) { base = known; break; }
    nodes.push(cur);
    cur = "source" in cur ? cur.source : cur.kind === "join" || cur.kind === "asofJoin" ? cur.left : cur.kind === "union" ? cur.inputs[0] : undefined;
  }
  for (let i = nodes.length - 1, n = base + 1; i >= 0; i--, n++) chainLengths.set(nodes[i]!, n);
  return base + nodes.length;
}

type Tracked = { readonly val: unknown; readonly verb: number; readonly place: Place };

function pushTrackedExpr(node: Node, verb: number, place: Place, todo: Tracked[]): void {
  const keys = (sort: readonly SortKey[] | undefined, base: Place): void => {
    if (!sort) return;
    for (let i = 0; i < sort.length; i++) todo.push({ val: sort[i]!.expr, verb, place: stepPlace(stepPlace(base, i), "expr") });
  };
  if (node.kind === "shift") {
    todo.push({ val: node.arg, verb, place: stepPlace(place, "arg") });
    const byPlace = stepPlace(place, "by");
    for (let i = 0; i < node.by.length; i++) todo.push({ val: node.by[i]!, verb, place: stepPlace(byPlace, i) });
    keys(node.orderBy, stepPlace(place, "orderBy"));
  } else if (node.kind === "window") {
    todo.push({ val: node.body, verb, place: stepPlace(place, "body") });
    const scopePlace = stepPlace(place, "scope");
    const byPlace = stepPlace(scopePlace, "by");
    for (let i = 0; i < node.scope.by.length; i++) todo.push({ val: node.scope.by[i]!, verb, place: stepPlace(byPlace, i) });
    if (node.scope.kind === "cum") keys(node.scope.orderBy, stepPlace(scopePlace, "orderBy"));
    else if (node.scope.kind === "roll") {
      const framePlace = stepPlace(scopePlace, "frame");
      if (node.scope.frame.kind === "rows") keys(node.scope.frame.orderBy, stepPlace(framePlace, "orderBy"));
      else todo.push({ val: node.scope.frame.on, verb, place: stepPlace(framePlace, "on") });
    }
  } else if (node.kind === "agg") {
    const argsPlace = stepPlace(place, "args");
    for (let i = 0; i < node.args.length; i++) todo.push({ val: node.args[i]!, verb, place: stepPlace(argsPlace, i) });
    todo.push({ val: node.where, verb, place: stepPlace(place, "where") });
    keys(node.options.orderBy, stepPlace(stepPlace(place, "options"), "orderBy"));
  }
}

/**
 * A loop over an explicit stack, so a deep plan costs no stack (L13). `first` passes over what depends on the order of
 * rows: pass 1 holds its order to the frame's evidence (S1) before anything that has no lowering refuses by name.
 */
function compiles(root: PlanNode, first = false, uniqueOrdered?: ReadonlySet<Node>): void {
  const todo: Tracked[] = [{ val: root, verb: chainLength(root) - 1, place: ROOT_PLACE }];
  // The ranks that stand alone under over, where alone they mean something (decision 0073).
  const ranks = new WeakSet<object>();
  const seen = new WeakSet<object>();
  while (todo.length) {
    const { val: value, verb, place } = todo.pop()!;
    if (value === null || typeof value !== "object") continue;
    const at = value as { kind?: string; kernel?: string; body?: { kind?: string; kernel?: string }; scope?: { kind: string }; where?: unknown; distinct?: boolean; options?: { orderBy?: readonly SortKey[] } };
    if (at.kind === "window" && at.scope?.kind === "over" && at.body?.kind === "agg" && RANKED.test(at.body.kernel!)) ranks.add(at.body);
    if (at.kind !== "agg") {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    try {
      if (at.kind === "agg" && RANKED.test(at.kernel!)) {
        if (!ranks.has(value) || at.where || at.distinct) fail("E-COMBO", `${at.kernel}() is a ranking function and must be used directly inside over() without where() or distinct() (spec §5.3).`);
        if (!first && !at.options?.orderBy?.length) fail("E-ORDER", `${at.kernel}() in this plan has no orderBy (builders materialize eventTime and tieBreakSeq into the plan; S1, spec §8.5).`, { suggestion: "Pass orderBy explicitly, or rebuild the plan using frame builders." });
        pushTrackedExpr(value as Node, verb, place, todo);
        continue;
      }
      if (at.kind === "shift") {
        if (!first && !(value as Extract<Node, { kind: "shift" }>).orderBy.length) {
          fail("E-ORDER", "shift() in this plan has no orderBy (builders materialize eventTime and tieBreakSeq into the plan; S1, spec §8.5).", { suggestion: "Pass orderBy explicitly, or rebuild the plan using frame builders." });
        }
        pushTrackedExpr(value as Node, verb, place, todo);
        continue;
      }
      const node = value as { kind?: string; name?: string; op?: string; kernel?: string; side?: string; bucket?: unknown; scope?: { kind: string }; options?: object; distinct?: boolean; how?: string; where?: readonly Node[] };
      const ordered = first && (node.kind === "shift" || node.kind === "window" || (node.kind === "agg" && ORDERED.test(node.kernel!)));
      const waits =
        node.kind === undefined || Array.isArray(value) || ordered ? undefined
        : node.kind === "builtin" ? (hasBuiltin(node.name!) ? undefined : written(node.name!))
        : node.kind === "window" ? undefined
        : !LOWERED.test(node.kind) ? written(node.scope?.kind ?? node.kind)
        : node.op && Object.hasOwn(WRITTEN, node.op) ? written(node.op)
        : node.kind !== "agg" ? undefined
        : reduction(node as Parameters<typeof reduction>[0], uniqueOrdered);
      if (waits) notYet(`Compiling ${waits}`);
    } catch (err) {
      attachErrorLocation(err, verb, placePath(place));
      throw err;
    }
    const node = value as { kind?: string };
    const ordered = first && (node.kind === "shift" || node.kind === "window" || (node.kind === "agg" && ORDERED.test((node as { kernel?: string }).kernel!)));
    // How far back a relative time is, is a length and not a node.
    if (node.kind === "relativeTime") continue;
    // The roles a declaration holds and the laws an `expect` states are data: a measure has a kind and so has a law, and neither is a node.
    if (node.kind === "annotate" || node.kind === "expect") todo.push({ val: (value as { source: unknown }).source, verb: verb - 1, place: stepPlace(place, "source") });
    // An aggregation's bucket holds Duration/Fill data beside its `on` expression: traverse only its AST children.
    else if (node.kind === "aggregate") {
      const a = value as Extract<PlanNode, { kind: "aggregate" }>;
      todo.push(
        { val: a.source, verb: verb - 1, place: stepPlace(place, "source") },
        { val: a.keys, verb, place: stepPlace(place, "keys") },
        { val: a.measures, verb, place: stepPlace(place, "measures") },
        ...(a.bucket ? [{ val: a.bucket.on, verb, place: stepPlace(stepPlace(place, "bucket"), "on") }] : []),
      );
    } else if (node.kind === "asofJoin") {
      const a = value as Extract<PlanNode, { kind: "asofJoin" }>;
      todo.push(
        { val: a.left, verb: verb - 1, place: stepPlace(place, "left") },
        { val: a.right, verb: chainLength(a.right) - 1, place: stepPlace(place, "right") },
      );
      if (a.tieBreak !== "unique") {
        const tbPlace = stepPlace(place, "tieBreak");
        for (let i = 0; i < a.tieBreak.length; i++) todo.push({ val: a.tieBreak[i], verb, place: stepPlace(tbPlace, i) });
      }
      if (a.validate) todo.push({ val: a.validate.valid, verb, place: stepPlace(stepPlace(place, "validate"), "valid") });
      if (a.recordedAt && "cutoff" in a.recordedAt) todo.push({ val: a.recordedAt.cutoff, verb, place: stepPlace(stepPlace(place, "recordedAt"), "cutoff") });
    } else if (node.kind === "union") {
      const u = value as Extract<PlanNode, { kind: "union" }>;
      const inputsPlace = stepPlace(place, "inputs");
      for (let i = 0; i < u.inputs.length; i++) {
        const inp = u.inputs[i]!;
        todo.push({ val: inp, verb: i === 0 ? verb - 1 : chainLength(inp) - 1, place: stepPlace(inputsPlace, i) });
      }
    }
    // What depends on the order of rows, passed over now, and every reduction have their expressions looked into, and not their scope
    // or their options, which are data. A built-in's options (durations, zones) are data too.
    else if (node.kind === "builtin") {
      const args = (value as Extract<Node, { kind: "builtin" }>).args;
      const argsPlace = stepPlace(place, "args");
      for (let i = 0; i < args.length; i++) todo.push({ val: args[i]!, verb, place: stepPlace(argsPlace, i) });
    } else if (node.kind === "subquery") {
      const sq = value as Extract<Node, { kind: "subquery" }>;
      todo.push({ val: sq.plan, verb: chainLength(sq.plan) - 1, place: stepPlace(place, "plan") });
    } else if (node.kind === "inSubquery") {
      const sq = value as Extract<Node, { kind: "inSubquery" }>;
      todo.push({ val: sq.arg, verb, place: stepPlace(place, "arg") });
      todo.push({ val: sq.plan, verb: chainLength(sq.plan) - 1, place: stepPlace(place, "plan") });
    } else if (ordered || node.kind === "agg" || node.kind === "window") {
      pushTrackedExpr(value as Node, verb, place, todo);
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) todo.push({ val: value[i], verb, place: stepPlace(place, i) });
    } else {
      const plan = typeof node.kind === "string" && Object.hasOwn(PLAN_KINDS, node.kind);
      for (const [key, part] of Object.entries(value)) {
        const childVerb = plan && (key === "source" || key === "left") ? verb - 1 : plan && key === "right" ? chainLength(part as PlanNode) - 1 : verb;
        todo.push({ val: part, verb: childVerb, place: stepPlace(place, key) });
      }
    }
  }
}

/** The plan nodes, which hold expressions and other plans: an expression in one of them stands in what it says here. */
const PLAN_KINDS: Readonly<Record<string, string>> = {
  scan: "a scan", view: "a view", inline: "an inline table", rawQuery: "a raw query", filter: "a filter", project: "a projection", drop: "a drop", rename: "a rename", aggregate: "an aggregation", distinct: "a distinct",
  sort: "a sort key", limit: "a limit", limitBy: "a limitBy", join: "a join's condition", asofJoin: "an as-of join", union: "a union", latestBy: "latestBy", explode: "an explode", unpivot: "an unpivot", annotate: "roles", expect: "a law",
};

const WINDOW_PLACES = new Set(["a projection", "a filter", "a sort key"]);

/**
 * Where a window may stand (S17, S18, decisions 0070, 0139): in a projection, a filter, or a sort key
 * (auto-staged in sql.ts). Inside an aggregation, a join's condition, or another window/reduction it still
 * refuses by name. A server aggregate cannot share a joint sample, so beside another reduction under one it refuses too. A loop (L13).
 */
function placesWindows(root: PlanNode): void {
  const todo: { readonly val: unknown; readonly where: string; readonly verb: number; readonly place: Place }[] = [
    { val: root, where: "a plan", verb: chainLength(root) - 1, place: ROOT_PLACE },
  ];
  const seen = new WeakMap<object, string>();
  while (todo.length) {
    const { val: value, where, verb, place } = todo.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (seen.get(value) === where) continue;
    seen.set(value, where);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) todo.push({ val: value[i], where, verb, place: stepPlace(place, i) });
      continue;
    }
    const node = value as { kind?: unknown; body?: Node; scope?: { kind: string; support?: string } };
    const plan = typeof node.kind === "string" && Object.hasOwn(PLAN_KINDS, node.kind) ? node.kind : undefined;
    try {
      if (node.kind === "window") {
        if (!WINDOW_PLACES.has(where)) notYet(`Compiling a window in ${where}`);
        const made = leavesOf(node.body!);
        if (node.scope!.support === "joint" && made.length > 1 && made.some((leaf) => leaf.kind === "aggCall")) notYet("Compiling a server aggregate alongside another reduction in the same window");
      }
      if (node.kind === "shift" && !WINDOW_PLACES.has(where)) notYet(`Compiling a shift in ${where}`);
    } catch (err) {
      attachErrorLocation(err, verb, placePath(place));
      throw err;
    }
    if (node.kind === "subquery") {
      const sq = value as Extract<Node, { kind: "subquery" }>;
      todo.push({ val: sq.plan, where: "a plan", verb: chainLength(sq.plan) - 1, place: stepPlace(place, "plan") });
      continue;
    }
    if (node.kind === "inSubquery") {
      const sq = value as Extract<Node, { kind: "inSubquery" }>;
      todo.push({ val: sq.arg, where, verb, place: stepPlace(place, "arg") });
      todo.push({ val: sq.plan, where: "a plan", verb: chainLength(sq.plan) - 1, place: stepPlace(place, "plan") });
      continue;
    }
    if (node.kind === "union") {
      const inputs = (value as Extract<PlanNode, { kind: "union" }>).inputs;
      const inputsPlace = stepPlace(place, "inputs");
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i]!;
        todo.push({ val: inp, where: "a plan", verb: i === 0 ? verb - 1 : chainLength(inp) - 1, place: stepPlace(inputsPlace, i) });
      }
      continue;
    }
    for (const [key, part] of Object.entries(value)) {
      const isPlanEdge = plan !== undefined && (key === "source" || key === "left" || key === "right" || key === "inputs");
      const here = plan === undefined ? (node.kind === "window" || node.kind === "shift" || node.kind === "agg" ? "a reduction over a window" : where)
        : isPlanEdge ? "a plan"
        : PLAN_KINDS[plan]!;
      const childVerb = plan !== undefined && (key === "source" || key === "left") ? verb - 1 : plan !== undefined && key === "right" ? chainLength(part as PlanNode) - 1 : verb;
      // What a reduction is over, outside a window, is the aggregation's: a window there is a reduction over a window.
      todo.push({ val: part, where: plan === undefined && node.kind === "agg" && where !== "a projection" ? where : here, verb: childVerb, place: stepPlace(place, key) });
    }
  }
}

/**
 * Collects every distinct missing lowering (`Compiling ...`) in `root`, in the order the plan holds them:
 * upstream plan stages first (source / left then right / inputs), then the stage itself, then its expressions
 * left-to-right (#153). Iterative for L13 stack safety; internal helper (not re-exported from `src/index.ts`).
 */
export function missingLowerings(input: PlanNode | { readonly root: PlanNode }): string[] {
  const root: PlanNode = "root" in input ? input.root : input;
  const found: string[] = [];
  const added = new Set<string>();
  const record = (reason: string): void => {
    if (!added.has(reason)) {
      added.add(reason);
      found.push(reason);
    }
  };
  const checkExpr = (exprRoot: unknown, initialWhere: string): void => {
    const todo: (readonly [unknown, string])[] = [[exprRoot, initialWhere]];
    const seen = new WeakMap<object, string>();
    while (todo.length) {
      const [value, where] = todo.pop()!;
      if (value === null || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) todo.push([value[i], where]);
        continue;
      }
      const node = value as { kind?: string; name?: string; op?: string; kernel?: string; body?: Node; scope?: { kind: string; support?: string }; where?: unknown; distinct?: boolean; options?: { orderBy?: readonly SortKey[] } };
      if (node.kind !== "agg") {
        if (seen.get(value) === where) continue;
        seen.set(value, where);
      }
      if (node.kind === "subquery") {
        for (const reason of missingLowerings((value as Extract<Node, { kind: "subquery" }>).plan)) record(reason);
        continue;
      }
      if (node.kind === "inSubquery") {
        const sq = value as Extract<Node, { kind: "inSubquery" }>;
        todo.push([sq.arg, where]);
        for (const reason of missingLowerings(sq.plan)) record(reason);
        continue;
      }
      if (node.kind === "window") {
        if (!WINDOW_PLACES.has(where)) record(`Compiling a window in ${where}`);
        const made = leavesOf(node.body!);
        if (node.scope?.support === "joint" && made.length > 1 && made.some((leaf) => leaf.kind === "aggCall")) {
          record("Compiling a server aggregate alongside another reduction in the same window");
        }
      }
      if (node.kind === "shift" && !WINDOW_PLACES.has(where)) record(`Compiling a shift in ${where}`);
      let waits: string | undefined;
      if (node.kind === "builtin") waits = hasBuiltin(node.name!) ? undefined : written(node.name!);
      else if (node.kind === "window") waits = undefined;
      else if (node.kind !== undefined && !LOWERED.test(node.kind)) waits = written(node.scope?.kind ?? node.kind);
      else if (node.op && Object.hasOwn(WRITTEN, node.op)) waits = written(node.op);
      else if (node.kind === "agg" && !RANKED.test(node.kernel!)) {
        try {
          waits = reduction(node);
        } catch {
          waits = undefined;
        }
      }
      if (waits) record(`Compiling ${waits}`);
      if (node.kind === "relativeTime" || node.kind === "lit" || node.kind === "param" || node.kind === "col" || node.kind === "var") continue;
      const nextWhere = node.kind === "window" || node.kind === "shift" || node.kind === "agg" ? "a reduction over a window" : where;
      const children: readonly unknown[] =
        node.kind === "builtin" ? (value as Extract<Node, { kind: "builtin" }>).args
        : node.kind === "shift" || node.kind === "window" || node.kind === "agg" ? expressionsOf(value as Node)
        : Object.values(value);
      const childWhere = node.kind === "agg" && where !== "a projection" ? where : nextWhere;
      for (let i = children.length - 1; i >= 0; i--) todo.push([children[i], childWhere]);
    }
  };

  // Iterative post-order over plan stages: upstream sources first, then this stage and its expressions left-to-right.
  const stack: { node: PlanNode; visited: boolean }[] = [{ node: root, visited: false }];
  const seenPlans = new WeakSet<object>();
  while (stack.length) {
    const frame = stack.pop()!;
    const node = frame.node as PlanNode & { source?: PlanNode; left?: PlanNode; right?: PlanNode; inputs?: readonly PlanNode[]; kind: string };
    if (!frame.visited) {
      if (seenPlans.has(node)) continue;
      seenPlans.add(node);
      stack.push({ node, visited: true });
      const upstream: PlanNode[] = [];
      if (node.source && typeof node.source === "object" && "kind" in node.source) upstream.push(node.source);
      if (node.left && typeof node.left === "object" && "kind" in node.left) upstream.push(node.left);
      if (node.right && typeof node.right === "object" && "kind" in node.right) upstream.push(node.right);
      if (Array.isArray(node.inputs)) {
        for (const inp of node.inputs) if (inp && typeof inp === "object" && "kind" in inp) upstream.push(inp);
      }
      for (let i = upstream.length - 1; i >= 0; i--) stack.push({ node: upstream[i]!, visited: false });
      continue;
    }
    if (!LOWERED.test(node.kind)) record(`Compiling ${written(node.kind)}`);
    const where = PLAN_KINDS[node.kind] ?? "a plan";
    if (node.kind === "scan" || node.kind === "inline" || node.kind === "drop" || node.kind === "rename" || node.kind === "distinct" || node.kind === "limit" || node.kind === "limitBy" || node.kind === "explode" || node.kind === "unpivot" || node.kind === "annotate" || node.kind === "expect") continue;
    if (node.kind === "aggregate") {
      const a = node as Extract<PlanNode, { kind: "aggregate" }>;
      checkExpr(a.keys, where);
      if (a.bucket) checkExpr(a.bucket.on, where);
      checkExpr(a.measures, where);
    } else if (node.kind === "asofJoin") {
      const a = node as Extract<PlanNode, { kind: "asofJoin" }>;
      if (a.tieBreak !== "unique") checkExpr(a.tieBreak, where);
      if (a.validate) checkExpr(a.validate.valid, where);
      if (a.recordedAt && "cutoff" in a.recordedAt) checkExpr(a.recordedAt.cutoff, where);
    } else {
      for (const [key, part] of Object.entries(node)) {
        if (key === "kind" || key === "source" || key === "left" || key === "right" || key === "inputs") continue;
        checkExpr(part, where);
      }
    }
  }
  return found;
}

/** The reductions a composite is made of. */
function leavesOf(node: Node, found: Node[] = []): Node[] {
  const todo: unknown[] = [node];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const one = value as { kind?: string; arg?: unknown };
    if (one.kind === "subquery") continue;
    if (one.kind === "inSubquery") {
      todo.push(one.arg);
      continue;
    }
    if (one.kind === "agg" || one.kind === "aggCall") found.push(one as Node);
    else for (const part of Object.values(value)) todo.push(part);
  }
  return found;
}

// ---- the plan, given again to the builders ------------------------------------------

/** The expressions an order-dependent node holds: what it reads, its partition and its order. */
function expressionsOf(node: Node): unknown[] {
  const keys = (sort: readonly SortKey[] | undefined): unknown[] => (sort ?? []).map((key) => key.expr);
  if (node.kind === "shift") return [node.arg, ...node.by, ...keys(node.orderBy)];
  if (node.kind === "window") return [node.body, ...node.scope.by, ...(node.scope.kind === "cum" ? keys(node.scope.orderBy) : node.scope.kind === "roll" ? (node.scope.frame.kind === "rows" ? keys(node.scope.frame.orderBy) : [node.scope.frame.on]) : [])];
  return node.kind === "agg" ? [...node.args, node.where, ...keys(node.options.orderBy)] : [];
}

/** The method of an expression that makes each operator. */
const METHOD: Readonly<Record<string, string>> = { NOT: "not", IS_NULL: "isNull", NEG: "neg", ABS: "abs", IS_NAN: "isNaN", NAN_TO_NULL: "nanToNull", IS_FINITE: "isFinite", IS_INFINITE: "isInfinite", FINITE_OR_NULL: "finiteOrNull", ADD: "add", SUB: "sub", MUL: "mul", DIV: "div", INT_DIV_OR_NULL: "floordiv", MOD_OR_NULL: "mod", POW: "pow", EQ: "eq", EQ_NULL_SAFE: "eqNullSafe", NEQ: "ne", LT: "lt", LTE: "le", GT: "gt", GTE: "ge", AND: "and", OR: "or" };
const SCALAR_KIND = /^(bool|int|float|decimal|string|enum|date|time|uuid|ip|h3)$/;
/** Returns undefined when a cast from `from` to `to` has a verified ClickHouse lowering (A18), or a refusal reason. */
function castRefusal(from: RType, to: RType, rawTo: string): string | undefined {
  if (from.kind === "any" || to.kind === "any") return "both source and target types must be known";
  if (/^(?:Nullable\()?(LowCardinality|SimpleAggregateFunction)\(/.test(rawTo)) return "target wrapper or FixedString width has no checked lowering";
  if (from.kind === "geo" && to.kind === "geo") {
    return from.geo === to.geo || to.geo === "Geometry" ? undefined : "unsupported geo conversion";
  }
  if (from.text === to.text) return SCALAR_KIND.test(to.kind) ? undefined : "non-scalar target";
  if (/^FixedString\(/.test(rawTo) || /^FixedString\(/.test(to.text)) return "target wrapper or FixedString width has no checked lowering";
  if (to.text === "String") return SCALAR_KIND.test(from.kind) ? undefined : "non-scalar source";
  if (from.kind === "string") {
    if (to.kind === "date") return "ClickHouse silently clamps out-of-range calendar strings when casting to Date/Date32";
    return /^(int|float|decimal|bool|uuid|ip|h3)$/.test(to.kind) ? undefined : "unsupported string conversion";
  }
  if (/^(int|float|decimal|h3)$/.test(from.kind)) return /^(int|float|decimal|bool|h3)$/.test(to.kind) ? undefined : "unsupported numeric conversion";
  if (from.kind === "bool") return /^(int|float|decimal)$/.test(to.kind) ? undefined : "unsupported Bool conversion";
  if ((from.kind === "date" || from.kind === "time") && (to.kind === "date" || to.kind === "time")) {
    return temporalCastRefusal(from, to);
  }
  return "unsupported conversion";
}
/** A comparison with its sides exchanged, where that is another operator. */
const TURNED: Readonly<Record<string, string>> = { LT: "GT", LTE: "GTE", GT: "LT", GTE: "LTE" };
type Call = Record<string, (...args: unknown[]) => Ex>;
/** The scopes of a reduction, as pass 1 calls them with what a plan holds. */
type Scoped = Record<"over" | "cum" | "roll", (options: object) => Ex>;
type Param = Extract<Node, { kind: "param" }>;
const untyped = (node: Node): node is Param => node.kind === "param" && node.type === undefined;
const NONE: ReadonlyMap<string, unknown> = new Map();
/** Maximum expression nesting depth accepted by compilation, safely below JS call-stack limits (L13, decision 0116). */
export const MAX_EXPR_DEPTH = 512;

export interface InlineParamInfo {
  readonly type: string;
  readonly columns: readonly InlineColSpec[];
}

class Binder {
  readonly user = new Map<string, UserParam>();
  /** Parameters backing `inline` table nodes, mapped to their ClickHouse `Array(Tuple(...))` type text and column specs. */
  readonly inlineParams = new Map<string, InlineParamInfo>();
  /** The parameters that stand as an operand of a comparison or in a list, where a NaN is refused (S27). */
  readonly compared = new Set<string>();
  /** Pending runtime law checks (`expect(..., { check: true })`) and join validations (`join({ validate: true })`). */
  readonly pendingChecks: PendingCheckSpec[] = [];
  /** `latestBy` nodes lacking uniqueness evidence, which append input columns as a deterministic fallback tie-break (S10). */
  readonly fallbackTieBreak = new Set<PlanNode>();
  /** Order-dependent agg nodes whose empty orderBy was proved total by partition uniqueness alone (S1, §8.4). */
  readonly uniqueOrdered = new Set<Node>();
  /** Subquery frame proofs captured during Pass 1 binding so loaded plans retain subquery ledger/laws. */
  readonly subProofs: Proof[] = [];
  readonly #sources: ReadonlyMap<string, readonly Col[]>;
  readonly #advice: Advisory[] | undefined;
  readonly #adviceOrigins: WeakMap<Advisory, string> | undefined;
  readonly #structIds: ReadonlyMap<PlanNode, string> | undefined;
  /** The columns of each side of the join whose condition is being bound (spec §5.1). */
  #sides: { readonly left: Fr["c"]; readonly right: Fr["c"] } | undefined;
  /** Column origins traced per plan node when collecting advisories (L13, L14/observed). */
  readonly #origins = new WeakMap<PlanNode, ReadonlyMap<string, ColumnOrigin | undefined>>();
  #curOrigins: ReadonlyMap<string, ColumnOrigin | undefined> | undefined;
  #sideOrigins: { readonly left: ReadonlyMap<string, ColumnOrigin | undefined>; readonly right: ReadonlyMap<string, ColumnOrigin | undefined> } | undefined;
  /** Active frame role facts traced when collecting A-SCHEME-MISMATCH advisories (§8.1). */
  #curFacts: Facts | undefined;
  #sideFacts: { readonly left: Facts; readonly right: Facts } | undefined;
  /** Complete observed lists for parameters standing beside observed columns (S25, L14/observed). */
  readonly paramObs = new Map<string, { readonly list: readonly string[]; readonly advPlace: Place; readonly node?: PlanNode }>();
  /** Declared column domains paired with comparison operators for bound parameters (S25, ADR 0161). */
  readonly paramDomains = new Map<string, { readonly domain: Domain; readonly op?: string; readonly advPlace: Place; readonly node?: PlanNode }[]>();
  /** First AST verb and Place where each user parameter was bound, for bind()-time validation errors. */
  readonly paramAt = new Map<string, { readonly verb?: number; readonly place: Place; readonly advPlace: Place; readonly node?: PlanNode }>();
  /** Bound lambda element variables currently in scope during arr.map/arr.filter binding. */
  readonly #vars = new Map<string, Ex>();
  /** Current expression recursion depth during binding (L13). */
  #exprDepth = 0;
  /** Active plan verb index, AST Place, advisory Place, and PlanNode during binding. */
  #verb: number | undefined;
  #place: Place = ROOT_PLACE;
  #advPlace: Place = ROOT_PLACE;
  #curNode: PlanNode | undefined;
  /** What pass 2 asks of the plan, as this pass bound it: columns, types, roles, and proofs of each plan node. */
  readonly seen: Seen = { frames: new WeakMap(), types: new WeakMap(), facts: new WeakMap(), proofs: new WeakMap() };

  /** Resolved ClickHouse dictionary lookups (`dictGet`) validated offline against catalog snapshots (O-20). */
  readonly dicts = new Map<Node, ResolvedDict>();
  /** The server's functions, as each catalog the plan's tables come from lists them (§3.1 rule 8). */
  readonly #functions: ReadonlySet<Functions>;
  readonly #dictionaries: readonly (readonly ResolvedDictionary[])[];
  /** Parsed server versions attached to catalog snapshots for version-aware advisories (#789). */
  readonly #serverVersions: readonly ParsedServerVersion[];

  constructor(
    sources: ReadonlyMap<string, readonly Col[]>,
    advice: Advisory[] | undefined,
    extraDicts?: readonly ResolvedDictionary[],
    adviceOrigins?: WeakMap<Advisory, string>,
    structIds?: ReadonlyMap<PlanNode, string>,
  ) {
    this.#sources = sources;
    this.#advice = advice;
    this.#adviceOrigins = adviceOrigins;
    this.#structIds = structIds;
    this.#functions = new Set([...sources.values()].flatMap((cols) => serverFunctions.get(cols) ?? []));
    const dicts = [...sources.values()].map((cols) => catalogDictionaries.get(cols)).filter((d): d is readonly ResolvedDictionary[] => Boolean(d?.length));
    if (extraDicts?.length) dicts.push(extraDicts);
    this.#dictionaries = [...new Set(dicts)];
    const versions = [...sources.values()].map((cols) => catalogServerVersion.get(cols)).filter((v): v is ParsedServerVersion => v !== undefined);
    this.#serverVersions = [...new Set(versions)];
  }

  #emitAdvice(adv: Omit<Advisory, "path">, originNode?: PlanNode, explicitPlace?: Place): void {
    if (!this.#advice) return;
    const path = branchPathOf(placePath(explicitPlace ?? this.#advPlace));
    const frozen: Advisory = Object.freeze(path ? { ...adv, path } : { ...adv });
    const src = originNode ?? this.#curNode;
    const origin = src ? this.#structIds?.get(src) : undefined;
    if (origin !== undefined && this.#adviceOrigins) this.#adviceOrigins.set(frozen, origin);
    this.#advice.push(frozen);
  }

  #at<T>(segments: readonly (string | number)[], fn: () => T): T {
    const prev = this.#place;
    const prevAdv = this.#advPlace;
    let cur = prev;
    let curAdv = prevAdv;
    for (let i = 0; i < segments.length; i++) {
      cur = stepPlace(cur, segments[i]!);
      curAdv = stepPlace(curAdv, segments[i]!);
    }
    this.#place = cur;
    this.#advPlace = curAdv;
    try {
      return fn();
    } catch (err) {
      attachErrorLocation(err, this.#verb, placePath(cur));
      throw err;
    } finally {
      this.#place = prev;
      this.#advPlace = prevAdv;
    }
  }

  /** Declared identifier scheme for a column reference, unwrapping `cast` and `NAN_TO_NULL`, plus concordance awareness (§8.1, ADR 0161). */
  /** Resolves column identity for scheme checks, unwrapping cast/NAN_TO_NULL while intentionally stopping at unbrand(). */
  #schemeTarget(expr: Node): { readonly scheme: string | undefined; readonly concordance: boolean } | undefined {
    if (!this.#advice) return undefined;
    let cur: Node | undefined = expr;
    while (cur) {
      if (cur.kind === "unary" && cur.op === "NAN_TO_NULL") cur = cur.arg;
      else if (cur.kind === "cast") cur = cur.arg;
      else break;
    }
    if (cur?.kind !== "col") return undefined;
    const facts = cur.side ? this.#sideFacts?.[cur.side] : this.#curFacts;
    if (facts?.roles.concordance) return { scheme: undefined, concordance: true };
    const id = facts?.roles.identifiers?.find(([col]) => col === cur.name)?.[1];
    return { scheme: id && "scheme" in id ? id.scheme : undefined, concordance: false };
  }

  /** Emit A-SCHEME-MISMATCH when equi-join keys pair differing declared schemes or a branded column meets an unbranded column outside a concordance (§8.1, §13, ADR 0161). */
  #checkKeySchemes(left: Facts, right: Facts, keys: readonly string[], verb: string): void {
    if (!this.#advice || !keys.length) return;
    if (left.roles.concordance || right.roles.concordance) return;
    const lMap = new Map(left.roles.identifiers ?? []);
    const rMap = new Map(right.roles.identifiers ?? []);
    for (const key of keys) {
      const l = lMap.get(key);
      const r = rMap.get(key);
      const ls = l && "scheme" in l ? l.scheme : undefined;
      const rs = r && "scheme" in r ? r.scheme : undefined;
      if ((ls !== undefined || rs !== undefined) && ls !== rs) {
        const detail =
          ls !== undefined && rs !== undefined
            ? `differing identifier schemes (${JSON.stringify(ls)} vs ${JSON.stringify(rs)})`
            : `identifier scheme ${JSON.stringify((ls ?? rs)!)} with an unbranded column`;
        this.#emitAdvice({
          code: "A-SCHEME-MISMATCH",
          message: `${verb} key ${JSON.stringify(key)} pairs ${detail} (§8.1).`,
          suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
        });
      }
    }
  }

  /** Complete observed value list for a column reference, when collecting advisories; undefined for incomplete/unknown observations (L14/observed). */
  #obsOf(node: Node): readonly string[] | undefined {
    if (!this.#advice || node.kind !== "col") return undefined;
    const map = node.side ? this.#sideOrigins?.[node.side] : this.#curOrigins;
    const origin = map?.get(node.name);
    if (!origin) return undefined;
    const cols = this.#sources.get(sourceKey(origin.database, origin.table));
    const obs = cols && observed.get(cols)?.get(origin.column);
    if (!obs?.values || obs.observed.complete !== true) return undefined;
    return obs.values.map((v) => v.value).filter((v): v is string => v !== null);
  }

  /** Declared column domain for a column reference, unwrapping `NAN_TO_NULL`, when collecting advisories (S25, ADR 0161). */
  #domainOf(expr: Node): Domain | undefined {
    if (!this.#advice) return undefined;
    let cur: Node | undefined = expr;
    while (cur?.kind === "unary" && cur.op === "NAN_TO_NULL") cur = cur.arg;
    if (cur?.kind !== "col") return undefined;
    const map = cur.side ? this.#sideOrigins?.[cur.side] : this.#curOrigins;
    const origin = map?.get(cur.name);
    if (!origin) return undefined;
    const cols = this.#sources.get(sourceKey(origin.database, origin.table));
    return cols && described.get(cols)?.columns.find((c) => c.name === origin.column)?.domain;
  }

  /**
   * A value beside a column with a declared domain or complete observed list (spec §4.2, §4.5). Outside the list,
   * range, or pattern it still compiles, and `advise()` says so: only a type closes a domain (S25, L14).
   */
  declared(
    rt: RType | undefined,
    value: Canonical,
    obsList?: readonly string[],
    domain?: Domain,
    op?: string,
    domainOnly = false,
    explicitPlace?: Place,
    originNode?: PlanNode,
  ): void {
    if (!this.#advice) return;
    const eqOrIn = op === undefined || op === "EQ" || op === "EQ_NULL_SAFE" || op === "NEQ" || op === "IN";
    const items = typeof value === "string" ? [value] : (value ?? []);
    if (!domainOnly && eqOrIn) {
      const isDeclared = Boolean(rt?.hint);
      const list = rt?.hint ?? (rt && (rt.kind === "enum" || rt.kind === "bool") ? undefined : obsList);
      if (list) {
        const kind = isDeclared ? "declared" : "observed";
        for (const one of items) {
          if (typeof one !== "string" || list.includes(one)) continue;
          const near = nearest(one, list);
          this.#emitAdvice(
            { code: "A-VALUE-OUTSIDE", message: `${JSON.stringify(one)} is not in the column's ${kind} value list (S25).`, suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : advisoryFixFor("A-VALUE-OUTSIDE") },
            originNode,
            explicitPlace,
          );
        }
      }
    }
    const baseRt = rt ? nullable(rt, false) : undefined;
    if (domain?.range && baseRt) {
      const r = domain.range;
      const bounds = `${r.minExclusive ? "(" : "["}${r.min ?? ""}, ${r.max ?? ""}${r.maxExclusive ? ")" : "]"}`;
      for (const one of items) {
        if (typeof one !== "string") continue;
        let bad = false;
        if (eqOrIn) {
          if (r.min !== undefined) {
            const cmp = compareCanonical(one, r.min, baseRt);
            if (cmp !== null && (cmp < 0 || (cmp === 0 && r.minExclusive))) bad = true;
          }
          if (!bad && r.max !== undefined) {
            const cmp = compareCanonical(one, r.max, baseRt);
            if (cmp !== null && (cmp > 0 || (cmp === 0 && r.maxExclusive))) bad = true;
          }
        } else if (op === "LT" || op === "LTE") {
          if (r.min !== undefined) {
            const cmp = compareCanonical(one, r.min, baseRt);
            if (cmp !== null && (cmp < 0 || (cmp === 0 && (op === "LT" || r.minExclusive)))) bad = true;
          }
        } else if (op === "GT" || op === "GTE") {
          if (r.max !== undefined) {
            const cmp = compareCanonical(one, r.max, baseRt);
            if (cmp !== null && (cmp > 0 || (cmp === 0 && (op === "GT" || r.maxExclusive)))) bad = true;
          }
        }
        if (bad) {
          this.#emitAdvice(
            {
              code: "A-VALUE-OUTSIDE",
              message: `${JSON.stringify(one)} is outside the column's declared range ${bounds} (S25).`,
              suggestion: "Check the value against the column's declared range, or refresh the snapshot if the data has changed.",
            },
            originNode,
            explicitPlace,
          );
        }
      }
    }
    if (domain?.pattern && eqOrIn && baseRt?.kind === "string") {
      const re = compileSafeRegex(domain.pattern.regex);
      if (re) {
        for (const one of items) {
          if (typeof one !== "string" || re.test(one)) continue;
          this.#emitAdvice(
            {
              code: "A-VALUE-OUTSIDE",
              message: `${JSON.stringify(one)} does not match the column's declared pattern /${domain.pattern.regex}/ (S25).`,
              suggestion: "Check the value against the column's declared pattern, or refresh the snapshot if the data has changed.",
            },
            originNode,
            explicitPlace,
          );
        }
      }
    }
    if (domain?.length && eqOrIn && baseRt?.kind === "string") {
      const { min, max } = domain.length;
      const bounds = `${min ?? ""}..${max ?? ""}`;
      for (const one of items) {
        if (typeof one !== "string") continue;
        const len = one.length;
        if ((min !== undefined && len < min) || (max !== undefined && len > max)) {
          this.#emitAdvice(
            {
              code: "A-VALUE-OUTSIDE",
              message: `${JSON.stringify(one)} (length ${len}) is outside the column's declared length ${bounds} (S25).`,
              suggestion: "Check the value length against the column's declared length, or refresh the snapshot if the data has changed.",
            },
            originNode,
            explicitPlace,
          );
        }
      }
    }
  }

  /**
   * One use of a parameter: its type, from its own text or from `peer`, the column beside it (S25), and
   * whether this is a place for it. `criterion` is whether a predicate holds it, which is where an optional
   * one may stand; `list` is whether it stands alone in `isIn`, which is where a list may (S26).
   */
  #use(
    node: Param,
    peer: RType | undefined,
    criterion: boolean,
    list = false,
    peerObs?: readonly string[],
    peerDomain?: Domain,
    peerOp?: string,
  ): Placeholder {
    const what = `Parameter ${JSON.stringify(node.name)}`;
    const rt = nodeType.get(node) ?? peer;
    if (!rt || rt.kind === "any" || rt.text === "") return fail("E-PARAM", `${what} has no inferred or declared type.`, { suggestion: "Compare it against a typed column, or pass an explicit type: param(name, type)." });
    if (node.optional && !criterion) fail("E-PARAM", `Optional parameter ${JSON.stringify(node.name)} can only be used inside a filter predicate that can be omitted (S26).`);
    const many = node.many === true;
    if (many !== list) fail("E-PARAM", `${what} is ${many ? "a list parameter and can only be used in isIn()" : "a scalar parameter, but isIn() requires a list parameter"} (S26).`);
    const base = nullable(rt, false);
    if (peerObs && !base.hint && base.kind !== "enum" && base.kind !== "bool" && !this.paramObs.has(node.name)) {
      this.paramObs.set(node.name, { list: peerObs, advPlace: this.#advPlace, node: this.#curNode });
    }
    if (peerDomain && (peerDomain.range || peerDomain.pattern || peerDomain.length)) {
      let checks = this.paramDomains.get(node.name);
      if (!checks) this.paramDomains.set(node.name, (checks = []));
      if (!checks.some((c) => c.domain === peerDomain && c.op === peerOp && c.node === this.#curNode)) {
        checks.push({ domain: peerDomain, ...(peerOp ? { op: peerOp } : {}), advPlace: this.#advPlace, node: this.#curNode });
      }
    }
    // The type it is sent as: the column's, and for an instant its precision in UTC, whatever zone the column has (S15, S25).
    if (this.inlineParams.has(node.name)) {
      fail("E-TYPE", `${what} collides with inline table parameter ${JSON.stringify(node.name)} (S25).`);
    }
    const next: UserParam = { type: slotType(many ? `Array(${base.text})` : base.text), rt: base, many, optional: node.optional === true };
    const seen = this.user.get(node.name);
    if (!seen) {
      this.user.set(node.name, next);
      this.paramAt.set(node.name, { verb: this.#verb, place: this.#place, advPlace: this.#advPlace, node: this.#curNode });
    }
    else if (seen.many !== many) fail("E-PARAM", `${what} is used as both a single value and a list (S26).`);
    else if (seen.optional !== next.optional) fail("E-PARAM", `${what} is used as both required and optional (S26).`);
    // Two instants of one precision are one type to send, whatever zones their columns have: the types named are the columns'.
    else if (seen.type !== next.type || seen.rt.kind !== base.kind) fail("E-TYPE", `${what} is used with conflicting types: ${irTypeText(seen.rt)} and ${irTypeText(base)} (S25).`);
    return new Placeholder(node.name, !node.optional);
  }

  /**
   * An expression on the frame whose columns are `c`. `peer` is the type beside a literal, for what a declared
   * list says of it; `grain` is the grain of the expression a literal stands beside, which a literal takes.
   */
  ex(node: Node, c: Fr["c"], criterion: boolean, peer?: RType, grain: Grain = "row", peerObs?: readonly string[], peerDomain?: Domain, peerOp?: string): Ex {
    if (++this.#exprDepth > MAX_EXPR_DEPTH) {
      this.#exprDepth--;
      try {
        fail("E-IR", `Expression nesting exceeds the compiler's maximum depth of ${MAX_EXPR_DEPTH} (L13).`, {
          suggestion: "Break deep expression chains across intermediate .assign() stages so compilation stays bounded.",
        });
      } catch (err) {
        attachErrorLocation(err, this.#verb, placePath(this.#place));
        throw err;
      }
    }
    try {
      const made = this.#ex(node, c, criterion, peer, grain, peerObs, peerDomain, peerOp);
      // A node met twice with two types, which a shared node could be, has none that pass 2 may rely on.
      const { types } = this.seen;
      if (!types.has(node)) types.set(node, made.rt);
      else if (types.get(node)?.text !== made.rt?.text) types.set(node, null);
      return made;
    } catch (err) {
      attachErrorLocation(err, this.#verb, placePath(this.#place));
      throw err;
    } finally {
      this.#exprDepth--;
    }
  }

  #ex(node: Node, c: Fr["c"], criterion: boolean, peer?: RType, grain: Grain = "row", peerObs?: readonly string[], peerDomain?: Domain, peerOp?: string): Ex {
    const ex = (part: Node, beside?: Ex, obs?: readonly string[], domain?: Domain, op?: string): Ex =>
      this.ex(part, c, criterion, beside?.rt, beside?.grain, obs, domain, op);
    const sorted = (keys: readonly SortKey[], base: readonly (string | number)[]): unknown[] =>
      keys.map((key, i) => ({
        by: this.#at([...base, i, "expr"], () => ex(key.expr)),
        dir: key.dir,
        nulls: key.nulls,
        ...(key.collate === undefined ? {} : { collate: key.collate }),
      }));
    switch (node.kind) {
      case "col": {
        // A reference taken from one side of a join reads that side, and stands only in that join's condition (spec §5.1).
        if (node.side && !this.#sides) fail("E-NAME", `Join-sided column reference ${JSON.stringify(node.name)} can only be used inside that join's where predicate (spec §5.1).`);
        // In a join's condition a column says which side it reads, as the callback's rows give it (spec §5.1).
        if (!node.side && this.#sides) fail("E-NAME", `Column ${JSON.stringify(node.name)} in a join where predicate does not specify left or right side (spec §5.1).`, { suggestion: "Write where: (l, r) => ... and reference columns through l or r." });
        const named = node.side ? this.#sides![node.side] : c;
        const col = node.name in named ? named[node.name] : undefined;
        if (col) return col;
        const available = Object.keys(named);
        if (available.length === 0) return new Ex(node, "row", ANY);
        const near = nearest(node.name, available);
        const preview = available.length <= 8
          ? available.join(", ")
          : `${available.slice(0, 8).join(", ")}, … (+${available.length - 8} more)`;
        const suggestion = near
          ? `Did you mean ${JSON.stringify(near)}? Available columns: ${preview}.`
          : `Available columns: ${preview}. If this reference came from another frame, use the callback parameter (r => ...) of this frame.`;
        return fail("E-NAME", `Column ${JSON.stringify(node.name)} does not exist in this frame.`, { suggestion });
      }
      case "var": {
        const bound = this.#vars.get(node.name);
        return bound ?? fail("E-IR", `Unbound lambda variable ${JSON.stringify(node.name)}.`);
      }
      case "lit": {
        const rt = nodeType.get(node) ?? ANY;
        if (node.value !== null) this.declared(rt.hint ? rt : peer, node.value, peerObs, peerDomain, peerOp);
        return new Ex(node, grain, rt, false);
      }
      case "param":
        this.#use(node, undefined, criterion, false, peerObs, peerDomain, peerOp);
        return new Ex(node, "row", nodeType.get(node)!, false);
      // A parameter of the printer's own, bound where the plan runs (§11.3): the plan says only how far back it is.
      case "relativeTime":
        return new Ex(node, "row", node.date === undefined ? INSTANT : t.Date32.rt, false);
      case "unary":
        return (this.#at(["arg"], () => ex(node.arg)) as unknown as Call)[METHOD[node.op]!]!();
      case "cast": {
        const arg = this.#at(["arg"], () => ex(node.arg));
        const target = typeOf(node.to);
        nodeType.set(node, target);
        const sqlTo = sqlTypeText(node.to);
        if (arg.rt.kind === "enum" && sqlTo === "String") return arg.cast(t.String);
        if (target.kind === "tuple" && !target.nullable && target.elements && ((arg.node.kind === "call" && arg.node.fn === "tuple" && arg.node.args.length === target.elements.length) || (arg.rt.kind === "tuple" && !arg.rt.nullable && arg.rt.elements && target.elements.length === arg.rt.elements.length))) {
          return arg.cast({ rt: target, text: node.to });
        }
        if (/int|float|decimal/.test(arg.rt.kind) && widenedType(arg.rt).text === sqlTo && target.kind !== "h3") return arg.widen();
        const reason = castRefusal(arg.rt, target, sqlTo);
        if (reason) return notYet(`Compiling a cast to ${node.to} from ${arg.rt.text || "an unknown type"}`, reason);
        return arg.cast({ rt: target, text: node.to });
      }
      case "as": {
        // A type stated, not converted: the argument as it is, typed as the plan says (§5.5). A ledger entry.
        const arg = this.#at(["arg"], () => ex(node.arg));
        return new Ex(node, arg.grain, nodeType.get(node)!, false);
      }
      case "call":
      case "aggCall": {
        // A server function, held to the server's list that the catalog of the plan's tables has, or to the allow-list it was read
        // under (§3.1 rule 8, §5.5).
        checkFunction(node.fn, node.kind === "aggCall", this.#functions, allowedCalls.has(node));
        if (node.kind === "call") {
          const coordOrderFns: Readonly<Record<string, string>> = {
            geoToH3: "geo.toH3(lon, lat, res)",
            geoDistance: "geo.distanceM(lon1, lat1, lon2, lat2)",
            greatCircleDistance: "geo.greatCircleM(lon1, lat1, lon2, lat2)",
            pointInPolygon: "geo.pointInPolygon(point, polygon)",
            h3PointDistM: "geo.h3PointDistM(lon1, lat1, lon2, lat2)",
            h3ToGeo: "geo.h3ToGeo(cell)",
            h3ToGeoBoundary: "geo.h3ToBoundary(cell)",
          };
          if (Object.hasOwn(coordOrderFns, node.fn)) {
            this.#emitAdvice({
              code: "A-GEO-COORD-ORDER",
              message: `Raw fn.${node.fn}() is sensitive to ClickHouse's (lon, lat) vs (lat, lon) coordinate order and server settings (geotoh3_argument_order / h3togeo_lon_lat_result_order).`,
              suggestion: `Use ${coordOrderFns[node.fn]} which enforces canonical (lon, lat) order across ClickHouse versions.`,
            });
          }
          if (node.fn === "h3PolygonToCells") {
            const affected = this.#serverVersions.find((v) => versionAtLeast(v, 26, 2) && !versionAtLeast(v, 26, 11));
            if (affected) {
              this.#emitAdvice({
                code: "A-GEO-VERSION-BUG",
                message: `ClickHouse ${affected.raw} has known h3PolygonToCells() coordinate/polygon regressions in 26.2–26.10.`,
                suggestion: "Use geo.h3PolygonToCells(polygon, res, mode) which lowers to h3PolygonToCellsWithContainment(), or upgrade ClickHouse to >= 26.11.",
              });
            }
          }
        }
        if (
          (node.kind === "call" && (node.fn === "lengthSpheroid" || node.fn === "exteriorRing")) ||
          node.fn === "groupPolygonUnion"
        ) {
          const tooOld = this.#serverVersions.find((v) => !versionAtLeast(v, 26, 11));
          if (tooOld) {
            const prefix = node.kind === "aggCall" ? "aggFn" : "fn";
            this.#emitAdvice({
              code: "A-GEO-VERSION-BUG",
              message: `${prefix}.${node.fn}() requires ClickHouse >= 26.11, but the catalog snapshot reports server version ${tooOld.raw}.`,
              suggestion: "Upgrade ClickHouse to >= 26.11 or avoid 26.11-only geo functions against older servers.",
            });
          }
        }
        return serverCall(
          node.fn,
          node.args.map((arg, i) => this.#at(["args", i], () => ex(arg))),
          node.kind === "aggCall",
          node.params.map((p, i) => this.#at(["params", i], () => ex(p))),
        );
      }
      case "raw":
        return rawFrom(node.parts.map((part, i) => (typeof part === "string" ? part : this.#at(["parts", i], () => ex(part)))));
      case "case": {
        // Recognise `fillNull` (`when([[x.isNull(), fill]], x)`) so non-nullable `fill` yields a non-nullable result.
        if (
          node.branches.length === 1 &&
          node.otherwise !== null &&
          node.branches[0]![0].kind === "unary" &&
          node.branches[0]![0].op === "IS_NULL" &&
          (node.branches[0]![0].arg === node.otherwise || canonicalText(node.branches[0]![0].arg) === canonicalText(node.otherwise))
        ) {
          const base = this.#at(["otherwise"], () => ex(node.otherwise!));
          const fillNode = node.branches[0]![1];
          const fill = this.#at(["branches", 0, 1], () => (untyped(fillNode) ? this.#use(fillNode, base.rt, criterion, false) : ex(fillNode, base)));
          return base.fillNull(fill);
        }
        const boundConds = node.branches.map(([cond], i) => this.#at(["branches", i, 0], () => this.ex(cond, c, false)));
        const boundVals: (Ex | Placeholder | undefined)[] = new Array(node.branches.length);
        let peerRt: RType | undefined;
        const mergePeer = (rt: RType): void => {
          if (rt.kind === "any" || rt.text === "") return;
          const base = nullable(rt, false);
          if (!peerRt) {
            peerRt = base;
          } else if (peerRt.text !== base.text) {
            if (isNumeric(peerRt) && isNumeric(base)) {
              const merged = fullKeyType(peerRt, base);
              if (typeof merged !== "string") peerRt = nullable(merged, false);
            } else if (peerRt.kind === "tuple" && base.kind === "tuple") {
              const merged = unionColType(peerRt, base);
              if (typeof merged !== "string") peerRt = nullable(merged, false);
            }
          }
        };
        for (let i = 0; i < node.branches.length; i++) {
          const val = node.branches[i]![1];
          if (!untyped(val)) {
            const bound = this.#at(["branches", i, 1], () => ex(val));
            boundVals[i] = bound;
            mergePeer(bound.rt);
          }
        }
        let otherwise: Ex | Placeholder | undefined;
        if (node.otherwise !== null && !untyped(node.otherwise)) {
          otherwise = this.#at(["otherwise"], () => ex(node.otherwise!));
          mergePeer(otherwise.rt);
        }
        for (let i = 0; i < node.branches.length; i++) {
          const val = node.branches[i]![1];
          if (untyped(val)) {
            boundVals[i] = this.#at(["branches", i, 1], () => this.#use(val, peerRt, criterion, false));
          }
        }
        if (node.otherwise !== null && untyped(node.otherwise)) {
          otherwise = this.#at(["otherwise"], () => this.#use(node.otherwise as Param, peerRt, criterion, false));
        }
        const branches = boundConds.map((cond, i) => [cond, boundVals[i]!] as const);
        const made = when(branches, otherwise);
        if (node.otherwise === null && !SCALAR_KIND.test(made.rt.kind)) {
          return notYet(`Compiling when() without otherwise for ${made.rt.text || made.rt.kind}`);
        }
        return made;
      }
      case "at": {
        const base = this.#at(["base"], () => ex(node.base));
        if (base.rt.kind === "any") {
          this.#at(["key"], () => this.ex(node.key, c, false));
          return new Ex(node, base.grain, ANY, false);
        }
        if (base.rt.kind !== "map") return fail("E-TYPE", `at needs a Map, not ${base.rt.text || base.rt.kind}.`);
        const item = base.rt.item!;
        if (!SCALAR_KIND.test(item.kind)) return notYet(`Compiling at() on Map with non-scalar value ${item.text || item.kind}`);
        const keySpec = base.rt.key!;
        if (untyped(node.key)) {
          this.#at(["key"], () => this.#use(node.key as Param, keySpec, false, false));
          return new Ex(node, base.grain, nullable(item), false);
        }
        const key = this.#at(["key"], () => this.ex(node.key, c, false, keySpec));
        if (keySpec.kind !== "any" && !comparable(keySpec, key.rt)) {
          return fail("E-TYPE", `at() key must be comparable with ${keySpec.text}, not ${key.rt.text || key.rt.kind}.`);
        }
        return base.at(key);
      }
      case "dictGet": {
        const dict = resolveDictionary(node.dictionary, this.#dictionaries);
        const attr = dict.attributes.get(node.attribute);
        if (!attr) {
          const names = [...dict.attributes.keys()];
          const near = nearest(node.attribute, names);
          return fail("E-NAME", `Dictionary ${JSON.stringify(dict.fullName)} has no attribute ${JSON.stringify(node.attribute)}.`, {
            suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : `Available attributes: ${names.join(", ")}.`,
          });
        }
        if (node.keys.length !== dict.keys.length) {
          fail("E-TYPE", `Dictionary ${JSON.stringify(dict.fullName)} expects ${dict.keys.length} key(s) (${dict.keys.map((k) => k.name).join(", ")}), got ${node.keys.length}.`);
        }
        const isPolyDict =
          Boolean(dict.layout && dict.layout.startsWith("POLYGON")) ||
          dict.keys.some((k) => k.rt.kind === "geo");
        if (isPolyDict) {
          const affected = this.#serverVersions.find((v) => versionAtLeast(v, 26, 2) && !versionAtLeast(v, 26, 11));
          if (affected) {
            this.#emitAdvice({
              code: "A-GEO-VERSION-BUG",
              message: `Polygon dictionary lookup ${JSON.stringify(dict.fullName)} on ClickHouse ${affected.raw} is affected by 26.2–26.10 polygon dictionary index/coordinate regressions.`,
              suggestion: "Verify point-in-polygon dictionary results on a known coordinate pair, or upgrade ClickHouse to >= 26.11.",
            });
          }
        }
        const bindArg = (part: Node, target: RType): Ex => {
          if (part.kind === "param" && part.type === undefined) {
            this.#use(part, target, criterion, false);
            const base = nullable(target, false);
            const { types } = this.seen;
            if (!types.has(part)) types.set(part, base);
            else if (types.get(part)?.text !== base.text) types.set(part, null);
            return new Ex(part, "row", base, false);
          }
          return this.ex(part, c, criterion, target);
        };
        const keyExs = node.keys.map((k, i) => this.#at(["keys", i], () => bindArg(k, dict.keys[i]!.rt)));
        const defEx = node.default ? this.#at(["default"], () => bindArg(node.default!, attr.rt)) : undefined;
        const checked = checkDictLookup(node.dictionary, node.attribute, keyExs, defEx, node.orNull === true, [[dict]]);
        this.dicts.set(node, { fullName: checked.fullName, attrRt: checked.attrRt, keyRts: checked.keyRts });
        return checked.ex;
      }
      case "geo": {
        const spec = GEO_OPS[node.op];
        if (!spec) fail("E-IR", `Unknown geo op ${JSON.stringify(node.op)}.`);
        if (node.args.length < spec.minArgs || node.args.length > spec.maxArgs) {
          fail("E-TYPE", `geo.${node.op}() expects ${spec.minArgs === spec.maxArgs ? spec.minArgs : `${spec.minArgs}..${spec.maxArgs}`} argument(s), got ${node.args.length}.`);
        }
        let anyNull = false;
        for (let i = 0; i < node.args.length; i++) {
          const arg = node.args[i]!;
          const kind = spec.argKinds[i]!;
          const peerRt =
            kind === "num" ? t.Float64.rt
            : kind === "int" ? t.Int64.rt
            : kind === "h3" ? t.H3Index.rt
            : kind === "str" ? t.String.rt
            : kind === "bool" ? t.Bool.rt
            : kind === "point" ? t.Point.rt
            : undefined;
          const boundArg = this.#at(["args", i], () => {
            if (arg.kind === "param" && arg.type === undefined && peerRt) {
              this.#use(arg, peerRt, criterion, false);
              const { types } = this.seen;
              if (!types.has(arg)) types.set(arg, peerRt);
              else if (types.get(arg)?.text !== peerRt.text) types.set(arg, null);
              return new Ex(arg, "row", peerRt, false);
            }
            return this.ex(arg, c, criterion, peerRt);
          });
          if (boundArg.grain !== "row") fail("E-COMBO", `geo.${node.op}() argument ${i + 1} must be a row expression.`);
          const err = checkGeoArgRt(boundArg.rt, kind);
          if (err) fail("E-TYPE", `geo.${node.op}() argument ${i + 1}: ${err}.`);
          if (boundArg.rt.nullable) {
            if (geoRejectsNullable(node.op)) {
              fail("E-TYPE", `geo.${node.op}() argument ${i + 1} cannot be Nullable because ClickHouse ${spec.ret.text} is non-nullable.`, {
                suggestion: `Filter nulls with .filter((r) => r.col.notNull()) or fill them with .fillNull(...) before calling geo.${node.op}().`,
              });
            }
            anyNull = true;
          }
        }
        const outRt = SCALAR_KIND.test(spec.ret.kind) ? nullable(spec.ret, anyNull) : spec.ret;
        return new Ex(node, "row", outRt, false);
      }
      case "subquery": {
        const savedSides = this.#sides;
        this.#sides = undefined;
        let sub: Fr;
        try {
          sub = this.#at(["plan"], () => this.frame(node.plan, this.#place, this.#advPlace));
        } finally {
          this.#sides = savedSides;
        }
        if (sub.cols.length !== 1) {
          fail("E-TYPE", `subquery() requires a single-column frame, got ${sub.cols.length} columns.`, {
            suggestion: "Select a single column or single aggregate measure before calling subquery(); for multi-column key filters use semiJoin().",
          });
        }
        const subProof = proofOf(sub);
        if (subProof.refused) throw subProof.refused;
        if (!atMostOneRow(subProof, factsOf(sub))) {
          fail("E-LAW", "subquery() requires a frame proved to return at most one row (ungrouped agg(), limit(1), or unique key pinned by constant equality).");
        }
        this.subProofs.push(subProof);
        const col = sub.cols[0]!;
        if (col.rt.kind !== "any" && !SCALAR_KIND.test(col.rt.kind)) {
          return notYet(`Compiling subquery() returning non-scalar ${col.rt.text || col.rt.kind}`, "ClickHouse scalar subqueries wrap empty results in Nullable(), which is unsupported for Array, Map, Tuple, JSON, and opaque types; use semiJoin() for multi-column filtering.");
        }
        return new Ex(node, "row", nullable(col.rt, true), false);
      }
      case "inSubquery": {
        const arg = this.#at(["arg"], () => ex(node.arg));
        const savedSides = this.#sides;
        this.#sides = undefined;
        let sub: Fr;
        try {
          sub = this.#at(["plan"], () => this.frame(node.plan, this.#place, this.#advPlace));
        } finally {
          this.#sides = savedSides;
        }
        if (sub.cols.length !== 1) {
          fail("E-TYPE", `isIn() requires a single-column frame, got ${sub.cols.length} columns.`, {
            suggestion: "Select a single column before calling isIn(); for multi-column key filters use semiJoin().",
          });
        }
        const subProof = proofOf(sub);
        if (subProof.refused) throw subProof.refused;
        this.subProofs.push(subProof);
        const col = sub.cols[0]!;
        if (col.rt.kind !== "any" && !SCALAR_KIND.test(col.rt.kind)) {
          return notYet(`Compiling isIn(frame) over non-scalar ${col.rt.text || col.rt.kind}`, "Use semiJoin() for multi-column or non-scalar membership filtering.");
        }
        if (!comparable(arg.rt, col.rt)) {
          const fix = castOneSide(arg.rt, col.rt);
          fail("E-TYPE", `${arg.rt.text || arg.rt.kind} is not comparable with ${col.rt.text || col.rt.kind}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
        }
        return new Ex(node, arg.grain, nullable(BOOL, arg.rt.nullable), false);
      }
      case "builtin": {
        const bindFn = BUILTIN_BIND[node.name as Builtin];
        if (!bindFn) return notYet(`Compiling ${node.name}()`);
        let hay: Ex;
        const firstArg = node.args[0]!;
        if (untyped(firstArg) && node.name === "str.concatWs") {
          this.#at(["args", 0], () => this.#use(firstArg, t.String.rt, criterion, false));
          hay = new Ex(firstArg, "row", t.String.rt, false);
        } else if (untyped(firstArg) && (node.name === "coalesce" || node.name === "greatest" || node.name === "least")) {
          let peer: RType | undefined;
          for (let i = 1; i < node.args.length; i++) {
            const candidate = node.args[i]!;
            if (untyped(candidate)) continue;
            const bound = this.#at(["args", i], () => ex(candidate));
            if (bound.rt.kind !== "any" && bound.rt.text !== "") {
              if (!peer) peer = nullable(bound.rt, false);
              else {
                const merged = fullKeyType(peer, nullable(bound.rt, false));
                if (typeof merged !== "string") peer = nullable(merged, false);
              }
            }
          }
          this.#at(["args", 0], () => this.#use(firstArg, peer, criterion, false));
          const pRt = peer ?? ANY;
          const { types } = this.seen;
          if (!types.has(firstArg)) types.set(firstArg, pRt);
          else if (types.get(firstArg)?.text !== pRt.text) types.set(firstArg, null);
          hay = new Ex(firstArg, "row", pRt, false);
        } else {
          hay = this.#at(["args", 0], () => ex(firstArg));
        }
        return bindFn(hay, node, {
          at: (segments, fn) => this.#at(segments, fn),
          bindExpr: (sub, expected, preserveCriterion) => this.ex(sub, c, preserveCriterion ? criterion : false, expected),
          bindParam: (sub, expected) => this.#use(sub, expected, criterion),
          bindUntypedStringParam: (p) => {
            const typed = Object.freeze({ ...p, type: "String" });
            nodeType.set(typed, t.String.rt);
            return typed;
          },
          withVar: (name, val, fn) => {
            const prev = this.#vars.get(name);
            this.#vars.set(name, val);
            try { return fn(); } finally { if (prev === undefined) this.#vars.delete(name); else this.#vars.set(name, prev); }
          },
          durationText,
          typeOf,
          stringTest,
          concat,
          concatWs,
          boolEx: (n, grain) => new Ex(n, grain, t.Bool.rt, false),
          isUntyped: (n): n is Extract<Node, { kind: "param" }> => untyped(n),
          isScalarKind: (k) => SCALAR_KIND.test(k),
          nonScalarArrAt: () => notYet(`Compiling arr.at() on Array of non-scalar ${hay.rt.item!.text || hay.rt.item!.kind}`),
          indivisibleFloor: (_hay, step) => notYet(`Compiling dt.floor() with step ${step.ns}ns on ${hay.rt.text}`),
        });
      }
      case "decimalDiv": {
        // The node states what `div` works out from the types: a quotient the builders did not write, at another scale or
        // of no decimal at all, is not one this version compiles. Either rounding is: the contracts name two (S13).
        const num = this.#at(["num"], () => ex(node.num));
        const den = this.#at(["den"], () => ex(node.den, num));
        const made = num.div(den);
        if (made.node.kind !== "decimalDiv") return fail("E-TYPE", `decimalDiv requires at least one Decimal operand and no Float operands (got ${num.rt.text || num.rt.kind}, whose quotient is Float64; S13, S14).`);
        if (made.node.scale !== node.scale) return notYet(`Compiling decimalDiv with scale ${node.scale} (operands imply scale ${made.node.scale})`);
        if (this.#advice && den.rt.kind === "decimal" && node.den.kind !== "lit" && made.node.scale < 4) {
          this.#emitAdvice({
            code: "A-DECIMAL-SCALE",
            message: `Decimal division (${num.rt.text} / ${den.rt.text}) keeps only ${made.node.scale} decimal place${made.node.scale === 1 ? "" : "s"} (S13), which can round ratios or shares.`,
            suggestion: advisoryFixFor("A-DECIMAL-SCALE"),
          });
        }
        return made;
      }
      case "bin": {
        // `between`/`inRange` share the same LHS node on both halves of AND: bind it once so deep nesting stays O(depth) (L13).
        if (
          node.op === "AND" &&
          node.lhs.kind === "bin" && node.rhs.kind === "bin" &&
          node.lhs.op === "GTE" && (node.rhs.op === "LTE" || node.rhs.op === "LT") &&
          node.lhs.lhs === node.rhs.lhs && !untyped(node.lhs.lhs)
        ) {
          const lhsBin = node.lhs;
          const rhsBin = node.rhs;
          const a = this.#at(["lhs", "lhs"], () => ex(lhsBin.lhs));
          const aDomain = this.#domainOf(lhsBin.lhs);
          const side = (half: Extract<Node, { kind: "bin" }>, key: "lhs" | "rhs"): Ex => {
            for (const part of [half.lhs, half.rhs]) if (part.kind === "param") this.compared.add(part.name);
            const rhs = this.#at([key, "rhs"], () => (untyped(half.rhs) ? this.#use(half.rhs, a.rt, criterion, false, undefined, aDomain, half.op) : ex(half.rhs, a, undefined, aDomain, half.op)));
            return this.#at([key], () => (a as unknown as Call)[METHOD[half.op]!]!(rhs));
          };
          return side(lhsBin, "lhs").and(side(rhsBin, "rhs"));
        }
        // An untyped parameter takes the type of what it is compared with (S25). Only a plan that arrived as data has one on the left.
        const compared = /^(EQ|EQ_NULL_SAFE|NEQ|[LG]TE?)$/.test(node.op);
        const eqOp = node.op === "EQ" || node.op === "EQ_NULL_SAFE" || node.op === "NEQ";
        if (compared) for (const side of [node.lhs, node.rhs]) if (side.kind === "param") this.compared.add(side.name);
        if (compared && untyped(node.lhs)) {
          const lhsParam = node.lhs;
          const rhs = this.#at(["rhs"], () => ex(node.rhs));
          const rhsOp = TURNED[node.op] ?? node.op;
          const lhs = this.#at(["lhs"], () => this.#use(lhsParam, rhs.rt, criterion, false, eqOp ? this.#obsOf(node.rhs) : undefined, this.#domainOf(node.rhs), rhsOp));
          return (rhs as unknown as Call)[METHOD[rhsOp]!]!(lhs);
        }
        const lhs = this.#at(["lhs"], () => ex(node.lhs));
        const lhsObs = eqOp ? this.#obsOf(node.lhs) : undefined;
        const lhsDomain = compared ? this.#domainOf(node.lhs) : undefined;
        const rhs = this.#at(["rhs"], () =>
          compared && untyped(node.rhs) ? this.#use(node.rhs, lhs.rt, criterion, false, lhsObs, lhsDomain, node.op) : ex(node.rhs, lhs, lhsObs, lhsDomain, compared ? node.op : undefined),
        );
        if (this.#advice && compared && node.lhs.kind === "lit" && node.lhs.value !== null && node.rhs.kind === "col" && rhs instanceof Ex) {
          this.declared(rhs.rt, node.lhs.value, eqOp ? this.#obsOf(node.rhs) : undefined, this.#domainOf(node.rhs), TURNED[node.op] ?? node.op);
        }
        const made = (lhs as unknown as Call)[METHOD[node.op]!]!(rhs);
        if (this.#advice && eqOp) {
          const lt = this.#schemeTarget(node.lhs);
          const rt = this.#schemeTarget(node.rhs);
          if (lt && rt && !lt.concordance && !rt.concordance && (lt.scheme !== undefined || rt.scheme !== undefined) && lt.scheme !== rt.scheme) {
            const detail =
              lt.scheme !== undefined && rt.scheme !== undefined
                ? `differing identifier schemes (${JSON.stringify(lt.scheme)} vs ${JSON.stringify(rt.scheme)})`
                : `identifier scheme ${JSON.stringify((lt.scheme ?? rt.scheme)!)} with an unbranded column`;
            this.#emitAdvice({
              code: "A-SCHEME-MISMATCH",
              message: `Comparison (${node.op === "EQ" ? "eq" : node.op === "EQ_NULL_SAFE" ? "eqNullSafe" : "ne"}) pairs ${detail} (§8.1).`,
              suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
            });
          }
        }
        if (
          this.#advice &&
          (node.op === "ADD" || node.op === "SUB" || node.op === "MUL") &&
          lhs.rt.kind === "int" &&
          rhs instanceof Ex &&
          rhs.rt.kind === "int" &&
          Math.max(lhs.rt.bits ?? 64, rhs.rt.bits ?? 64) === 64
        ) {
          const sym = node.op === "ADD" ? "+" : node.op === "SUB" ? "-" : "*";
          this.#emitAdvice({
            code: "A-INT-WRAP",
            message: `64-bit integer ${sym} (${lhs.rt.text || lhs.rt.kind}, ${rhs.rt.text || rhs.rt.kind}) can wrap silently on overflow in ClickHouse (S14).`,
            suggestion: advisoryFixFor("A-INT-WRAP"),
          });
        }
        // `div` writes a decimal quotient as a node of its own. A plain division that turns out to have a decimal on either side
        // was written where the types were not known, or by hand: the compiler does not guess its scale (spec §6.2).
        if (made.node.kind === "decimalDiv") fail("E-TYPE", "Division involving a Decimal requires a decimalDiv node with explicit scale and rounding (S13), but this plan used plain DIV without known types.", { suggestion: "Build the division on a typed frame so the compiler can record scale and rounding." });
        // The whole part of a decimal's quotient and what it leaves are specified (S14) and have no lowering.
        if ((node.op === "INT_DIV_OR_NULL" || node.op === "MOD_OR_NULL") && lhs.rt.kind === "decimal") notYet(`Compiling ${METHOD[node.op]}() of a Decimal`);
        return made;
      }
      case "in": {
        for (const value of node.values) if (value.kind === "param") this.compared.add(value.name);
        const arg = this.#at(["arg"], () => ex(node.arg));
        const argObs = this.#obsOf(node.arg);
        const argDomain = this.#domainOf(node.arg);
        const checkInScheme = () => {
          if (!this.#advice) return;
          const lt = this.#schemeTarget(node.arg);
          if (!lt || lt.concordance) return;
          for (const value of node.values) {
            const rt = this.#schemeTarget(value);
            if (rt && !rt.concordance && (lt.scheme !== undefined || rt.scheme !== undefined) && lt.scheme !== rt.scheme) {
              const detail =
                lt.scheme !== undefined && rt.scheme !== undefined
                  ? `differing identifier schemes (${JSON.stringify(lt.scheme)} vs ${JSON.stringify(rt.scheme)})`
                  : `identifier scheme ${JSON.stringify((lt.scheme ?? rt.scheme)!)} with an unbranded column`;
              this.#emitAdvice({
                code: "A-SCHEME-MISMATCH",
                message: `Comparison (isIn) pairs ${detail} (§8.1).`,
                suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
              });
              break;
            }
          }
        };
        const [first] = node.values;
        if (first && untyped(first) && first.many && node.values.length === 1) {
          checkInScheme();
          return arg.isIn(this.#at(["values", 0], () => this.#use(first, arg.rt, criterion, true, argObs, argDomain, "IN")));
        }
        // Each value is compared with the argument, so it meets what a comparison meets.
        let singleBound: Node | undefined;
        let itemTupNull = false;
        for (let i = 0; i < node.values.length; i++) {
          const value = node.values[i]!;
          this.#at(["values", i], () => {
            const bound = untyped(value)
              ? this.#use(value, arg.rt, criterion, false, argObs, argDomain, "IN")
              : ex(value, arg, argObs, argDomain, "IN");
            if (!untyped(value)) {
              arg.eq(bound);
              if (bound instanceof Ex && tupleHasNullable(bound.rt)) itemTupNull = true;
            }
            if (node.values.length === 1) {
              singleBound = bound instanceof Placeholder
                ? Object.freeze({ kind: "param", name: bound.name, ...(bound.required ? {} : { optional: true as const }) })
                : bound.node;
            }
          });
        }
        checkInScheme();
        const tupNull = tupleHasNullable(arg.rt) || itemTupNull;
        const outNull = arg.rt.nullable || (node.values.length > 0 && tupNull);
        return singleBound
          ? new Ex(Object.freeze({ kind: "in", arg: arg.node, values: Object.freeze([singleBound]) }), arg.grain, nullable(BOOL, outNull), false)
          : node.values.length > 0 && tupNull
            ? new Ex(Object.freeze({ kind: "in", arg: arg.node, values: Object.freeze([]) }), arg.grain, nullable(BOOL, true), false)
            : arg.isIn([]);
      }
      case "agg": {
        // The condition first: it is written first.
        const where = node.where && this.#at(["where"], () => this.ex(node.where!, c, true));
        const boundArgs = node.args.map((part, i) => this.#at(["args", i], () => ex(part)));
        const [arg, other] = boundArgs;
        const { p, ps, ddof, minCount, n, loadFactor, window: winOpt, mode, sep, orderBy, halflife, approx } = node.options;
        // An order, where one was written: it is held to the frame's uniqueness evidence before any lowering is (S1).
        const order = orderBy && { orderBy: orderBy.map((key, i) => ({ by: this.#at(["options", "orderBy", i, "expr"], () => ex(key.expr)), dir: key.dir, nulls: key.nulls, ...(key.collate === undefined ? {} : { collate: key.collate }) })) };
        const made =
          node.kernel === "ntile" ? ranking("ntile", order, n)
          : node.kernel === "nthValue" ? (() => {
            if (!arg) return fail("E-TYPE", "nthValue() requires an expression argument.");
            if (arg.rt.kind !== "any" && !SCALAR_KIND.test(arg.rt.kind)) {
              return notYet(`Compiling nthValue() on non-scalar ${arg.rt.text || arg.rt.kind}`);
            }
            return nthValue(arg, n, order);
          })()
          : RANKED.test(node.kernel) ? ranking(node.kernel as "rank", order)
          : !arg ? count()
          : node.kernel === "first" || node.kernel === "last" ? arg[node.kernel](order)
          : node.kernel === "argMax" || node.kernel === "argMin"
            ? order
              ? arg[node.kernel](order.orderBy)
              : arg[node.kernel](boundArgs.length === 2 ? boundArgs[1]! : boundArgs.slice(1))
          : node.kernel === "stringAgg" ? arg.stringAgg(sep)
          : node.kernel === "ewm" ? arg.ewm({ halflife: halflife && "rows" in halflife ? { rows: halflife.rows } : `${halflife!.ns}ns`, ...order })
          : node.kernel === "quantile" ? arg.quantile(Number(p), approx ? { approx } : undefined)
          : node.kernel === "quantiles" ? arg.quantiles(ps!.map(Number), approx ? { approx } : undefined)
          : node.kernel === "topK" ? arg.topK(n!, loadFactor !== undefined ? { loadFactor } : undefined)
          : node.kernel === "windowFunnel" ? windowFunnel({
              window: typeof winOpt === "number" ? winOpt : `${winOpt!.ns}ns`,
              on: arg,
              conditions: boundArgs.slice(1),
              ...(mode !== undefined ? { mode } : {}),
            })
          : node.kernel === "nunique" ? arg.nunique(approx ? { approx } : undefined)
          : node.kernel === "sum" && minCount !== undefined ? arg.sum({ minCount })
          : node.kernel === "std" || node.kernel === "var" ? arg[node.kernel]({ ddof })
          : node.kernel === "cov" ? arg.cov(other, { ddof })
          : node.kernel === "corr" || node.kernel === "wavg" ? arg[node.kernel](other)
          : (arg as unknown as Call)[node.kernel]!();
        const restricted = where ? made.where(where) : made;
        if ((node.kernel === "first" || node.kernel === "last" || node.kernel === "ewm" || node.kernel === "argMax" || node.kernel === "argMin") && orderBy?.some((k) => k.collate !== undefined)) {
          notYet(`Compiling ${node.kernel}() with collate in orderBy`, "ClickHouse argMax/argMin tuple ordering does not support COLLATE (S19).");
        }
        if (
          this.#advice &&
          node.kernel === "sum" &&
          arg &&
          arg.rt.kind === "int" &&
          (arg.rt.bits ?? 64) === 64
        ) {
          this.#emitAdvice({
            code: "A-INT-WRAP",
            message: `sum() over 64-bit integer (${arg.rt.text || arg.rt.kind}) stays 64-bit and can wrap silently on overflow in ClickHouse (S14).`,
            suggestion: advisoryFixFor("A-INT-WRAP"),
          });
        }
        return node.distinct ? restricted.distinct() : restricted;
      }
      // What depends on the order of rows is rebuilt so that its order is held to the frame's evidence (S1, L7). None of it
      // has a lowering yet: the check of lowerings that follows refuses it by name.
      case "shift": {
        const arg = this.#at(["arg"], () => ex(node.arg));
        if (arg.rt.kind !== "any" && !SCALAR_KIND.test(arg.rt.kind)) {
          return notYet(`Compiling shift() on ${arg.rt.text || arg.rt.kind}`, "ClickHouse cannot make an array, map or tuple NULL past the edge of a partition.");
        }
        return arg.shift(node.n, {
          by: node.by.map((key, i) => this.#at(["by", i], () => ex(key))),
          orderBy: sorted(node.orderBy, ["orderBy"]),
        });
      }
      case "window": {
        const { scope } = node;
        const bodyEx = this.#at(["body"], () => ex(node.body));
        const body = bodyEx as unknown as Scoped;
        const by = scope.by.map((key, i) => this.#at(["scope", "by", i], () => ex(key)));
        if (scope.kind === "over") return body.over({ by, support: scope.support });
        if (scope.kind === "cum") return body.cum({ by, orderBy: sorted(scope.orderBy, ["scope", "orderBy"]), support: scope.support });
        if (bodyEx.rt.kind === "array" || bodyEx.rt.kind === "map" || (bodyEx.rt.kind === "opaque" && !bodyEx.rt.nullable)) {
          return notYet(
            `Compiling roll() on ${bodyEx.rt.text || bodyEx.rt.kind}`,
            "ClickHouse cannot make an Array, Map, or non-nullable opaque type NULL below minPeriods or on a NULL time key; use over() or cum() instead.",
          );
        }
        const { frame } = scope;
        if (frame.kind === "time") {
          const on = this.#at(["scope", "frame", "on"], () => ex(frame.on));
          if (on.rt.kind !== "time" && on.rt.kind !== "date" && on.rt.kind !== "any") {
            fail("E-TYPE", `Time-based roll() requires a date or time column for 'on', not ${on.rt.text || on.rt.kind}.`);
          }
          if (on.rt.kind === "time" || on.rt.kind === "date") {
            const tickNs = on.rt.kind === "date" ? DAY : 10n ** BigInt(9 - (on.rt.precision ?? 0));
            const backNs = BigInt(frame.length.ns);
            const fwdNs = frame.following ? BigInt(frame.following.ns) : 0n;
            const backOffset = backNs === 0n ? 0n : frame.closed === "both" ? backNs / tickNs : (backNs - 1n) / tickNs;
            const fwdOffset = fwdNs / tickNs;
            if (backOffset > 2_147_483_646n || fwdOffset > 2_147_483_646n) {
              return notYet(
                `Compiling roll() over time with a window wider than 2,147,483,646 ticks of ${on.rt.text || on.rt.kind}`,
                "ClickHouse RANGE frames cap numeric offsets at 2,147,483,646 ticks (INT32_MAX - 1). Use a shorter window or a coarser timestamp precision.",
              );
            }
          }
          if (frame.following !== undefined) {
            return body.roll({
              preceding: `${frame.length.ns}ns`,
              following: `${frame.following.ns}ns`,
              on,
              closed: frame.closed,
              by,
              minPeriods: scope.minPeriods,
              support: scope.support,
            });
          }
          return body.roll({ window: `${frame.length.ns}ns`, on, closed: frame.closed, by, minPeriods: scope.minPeriods, support: scope.support });
        }
        if (frame.following !== undefined) {
          return body.roll({
            preceding: frame.n - 1,
            following: frame.following,
            orderBy: sorted(frame.orderBy, ["scope", "frame", "orderBy"]),
            by,
            minPeriods: scope.minPeriods,
            support: scope.support,
          });
        }
        return body.roll({ rows: frame.n, orderBy: sorted(frame.orderBy, ["scope", "frame", "orderBy"]), by, minPeriods: scope.minPeriods, support: scope.support });
      }
      default:
        return notYet(`Compiling ${node.kind}`);
    }
  }

  /** The frame a plan comes to. A loop down to the table and back up, so a long chain costs no stack (L13). */
  frame(root: PlanNode, basePlace: Place = ROOT_PLACE, baseAdvPlace: Place = basePlace): Fr {
    const chain: PlanNode[] = [];
    const places: Place[] = [];
    const advPlaces: Place[] = [];
    let node = root;
    let curPlace = basePlace;
    let curAdvPlace = baseAdvPlace;
    // A join or as-of join is on the chain of its left side and a union on its first input, as the printer reads it; other branches are chains of their own.
    for (; "source" in node || node.kind === "join" || node.kind === "asofJoin" || node.kind === "union";) {
      chain.push(node);
      places.push(curPlace);
      advPlaces.push(curAdvPlace);
      if ("source" in node) {
        node = node.source;
        curPlace = stepPlace(curPlace, "source");
        curAdvPlace = stepPlace(curAdvPlace, "source");
      } else if (node.kind === "join" || node.kind === "asofJoin") {
        node = node.left;
        curPlace = stepPlace(curPlace, "left");
        curAdvPlace = stepPlace(curAdvPlace, "left");
      } else {
        const transparent = isWithTotalsUnion(node);
        node = node.inputs[0]!;
        curPlace = stepPlace(stepPlace(curPlace, "inputs"), 0);
        if (!transparent) curAdvPlace = stepPlace(stepPlace(curAdvPlace, "inputs"), 0);
      }
    }
    const prevVerb = this.#verb;
    const prevPlace = this.#place;
    const prevAdvPlace = this.#advPlace;
    const prevNode = this.#curNode;
    const savedOrigins = this.#curOrigins;
    const savedFacts = this.#curFacts;
    try {
      this.#verb = 0;
      this.#place = curPlace;
      this.#advPlace = curAdvPlace;
      this.#curNode = node;
      let cols: readonly Col[];
      const emptyNs = Object.freeze(Object.create(null)) as Fr["c"];
      try {
        if (node.kind === "scan") {
          const found = this.#sources.get(sourceKey(node.database, node.table));
          if (!found) return fail("E-NAME", `No schema found for table ${node.database}.${node.table}.`);
          const desc = described.get(found);
          if (node.final && desc?.isView) {
            const kindLabel = desc.viewKind === "refreshable" ? "a refreshable materialized view"
              : desc.viewKind === "materialized" ? "a materialized view"
              : desc.viewKind ? `a ${desc.viewKind} view`
              : "a view";
            fail("E-TYPE", `final() cannot be called on ${desc.database}.${desc.table} because it is ${kindLabel} (${desc.engine}), not a MergeTree-family table.`, {
              suggestion: desc.viewMeta?.target
                ? `Call .final() on the underlying target table ${desc.viewMeta.target.database}.${desc.viewMeta.target.table} instead.`
                : "Remove .final() when querying a view, or query the underlying Replacing/CollapsingMergeTree table directly.",
            });
          }
          if (node.sample && desc?.isView) {
            const kindLabel = desc.viewKind === "refreshable" ? "a refreshable materialized view"
              : desc.viewKind === "materialized" ? "a materialized view"
              : desc.viewKind ? `a ${desc.viewKind} view`
              : "a view";
            fail("E-TYPE", `sample() cannot be called on ${desc.database}.${desc.table} because it is ${kindLabel} (${desc.engine}), not a table with a SAMPLE BY clause.`, {
              suggestion: desc.viewMeta?.target
                ? `Call .sample() on the underlying target table ${desc.viewMeta.target.database}.${desc.viewMeta.target.table} instead.`
                : "Remove .sample() when querying a view, or query the underlying MergeTree-family table with a SAMPLE BY clause directly.",
            });
          }
          cols = found;
        } else if (node.kind === "view") {
          for (let i = 0; i < node.args.length; i++) {
            this.#at(["args", i], () => this.ex(node.args[i]![1], emptyNs, false));
          }
          cols = Object.freeze([]);
        } else if (node.kind === "inline") {
          const hexCols = getInlineHexCols(node);
          const inlineCols: InlineColSpec[] = [];
          const elemTypes: string[] = [];
          cols = Object.freeze(
            node.columns.map(([colName, typeStr]) => {
              const rt = typeOf(typeStr);
              const isHex = hexCols?.has(colName) === true;
              inlineCols.push(Object.freeze(isHex ? { name: colName, rt, isHex: true } : { name: colName, rt }));
              const sqlT = typeText(sqlTypeText(typeStr));
              elemTypes.push(isHex ? (sqlT.startsWith("Nullable(") ? "Nullable(String)" : "String") : sqlT);
              return Object.freeze({ name: colName, rt });
            }),
          );
          const tupleType = `Array(Tuple(${elemTypes.join(", ")}))`;
          if (this.user.has(node.param)) {
            fail("E-TYPE", `Inline parameter ${JSON.stringify(node.param)} collides with expression parameter ${JSON.stringify(node.param)} (S25).`);
          }
          const existing = this.inlineParams.get(node.param);
          if (existing) {
            const same =
              existing.type === tupleType &&
              existing.columns.length === inlineCols.length &&
              existing.columns.every(
                (c, i) =>
                  c.name === inlineCols[i]!.name &&
                  irTypeText(c.rt) === irTypeText(inlineCols[i]!.rt) &&
                  Boolean(c.isHex) === Boolean(inlineCols[i]!.isHex),
              );
            if (!same) {
              fail("E-TYPE", `Inline parameter ${JSON.stringify(node.param)} is declared with conflicting column schemas: ${existing.type} and ${tupleType} (S25).`);
            }
          } else {
            this.inlineParams.set(node.param, Object.freeze({ type: tupleType, columns: Object.freeze(inlineCols) }));
          }
        } else if (node.kind === "rawQuery") {
          for (let i = 0; i < node.parts.length; i++) {
            const part = node.parts[i]!;
            if (typeof part !== "string") this.#at(["parts", i], () => this.ex(part, emptyNs, false));
          }
          cols = this.#sources.get(rawQuerySourceKey(node.parts)) ?? Object.freeze([]);
        } else {
          return notYet(`Compiling ${(node as { kind: string }).kind}()`);
        }
      } catch (err) {
        attachErrorLocation(err, 0, placePath(this.#place));
        throw err;
      }
      let frame = new Fr(node, cols, this.#sources, NONE);
      const recordSeen = (at: PlanNode, fr: Fr): void => {
        const proof = proofOf(fr);
        this.seen.frames.set(at, fr.cols);
        this.seen.facts.set(at, factsOf(fr));
        this.seen.proofs.set(at, proof);
        if (proof.uniqueOrdered) for (const n of proof.uniqueOrdered) this.uniqueOrdered.add(n);
        if (this.#advice) {
          const omitted = rollupOmittedOf(at);
          if (omitted?.length) {
            this.#emitAdvice(
              {
                code: "A-ROLLUP-DROPPED",
                message: `rollup() omitted numeric column(s) without a measure role: ${omitted.map((c) => JSON.stringify(c)).join(", ")} (§8.1).`,
                suggestion: advisoryFixFor("A-ROLLUP-DROPPED"),
              },
              at,
            );
          }
        }
      };
      recordSeen(node, frame);
      let atOrigins = this.#advice ? scanOrigins(node, this.#sources) : undefined;
      if (atOrigins) this.#origins.set(node, atOrigins);
      for (let stepVerb = 1; chain.length > 0; stepVerb++) {
        const next = chain.pop()!;
        const nextPlace = places.pop()!;
        const nextAdvPlace = advPlaces.pop()!;
        this.#curOrigins = atOrigins;
        this.#curFacts = this.#advice ? factsOf(frame) : undefined;
        this.#verb = stepVerb;
        this.#place = nextPlace;
        this.#advPlace = nextAdvPlace;
        this.#curNode = next;
        try {
          frame = this.#step(frame, next, nextPlace, nextAdvPlace);
        } catch (err) {
          attachErrorLocation(err, stepVerb, placePath(this.#place));
          throw err;
        }
        const stepProof = proofOf(frame);
        if (stepProof.refused) attachErrorLocation(stepProof.refused, stepVerb, placePath(nextPlace));
        recordSeen(next, frame);
        if (atOrigins) {
          atOrigins = stepOrigins(next, atOrigins, (sub) => this.#origins.get(sub) ?? new Map());
          this.#origins.set(next, atOrigins);
        }
      }
      return frame;
    } finally {
      this.#curFacts = savedFacts;
      this.#curOrigins = savedOrigins;
      this.#verb = prevVerb;
      this.#place = prevPlace;
      this.#advPlace = prevAdvPlace;
      this.#curNode = prevNode;
    }
  }

  #step(frame: Fr, node: PlanNode, nodePlace: Place, nodeAdvPlace: Place): Fr {
    const ex = (part: Node, criterion = false): Ex => this.ex(part, frame.c, criterion);
    const record = (named: readonly Named[], field: "exprs" | "keys" | "measures") => () =>
      listed(named.map(([name, part], i) => [name, this.#at([field, i, 1], () => ex(part))]));
    switch (node.kind) {
      case "filter": {
        const out = frame.filter(...node.predicates.map((predicate, i) => this.#at(["predicates", i], () => ex(predicate, true))));
        if (this.#advice && out !== frame) {
          for (const message of argByNonUnique(out.node, proofOf(frame), factsOf(frame))) {
            this.#emitAdvice({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") });
          }
          for (const message of derivedRoleAdvisories(out.node, factsOf(frame))) {
            this.#emitAdvice({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") });
          }
        }
        return out;
      }
      case "project": {
        const made = node.mode === "select" ? frame.select(record(node.exprs, "exprs")) : frame.assign(record(node.exprs, "exprs"));
        const out = after(frame, node, made.cols);
        if (this.#advice && made !== frame) {
          for (const message of argByNonUnique(made.node, proofOf(frame), factsOf(frame))) {
            this.#emitAdvice({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") });
          }
          for (const message of derivedRoleAdvisories(made.node, factsOf(frame))) {
            this.#emitAdvice({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") });
          }
        }
        return out;
      }
      case "drop": return frame.drop(...node.names);
      case "rename": return frame.rename(listed(node.pairs) as never);
      case "aggregate": {
        const auditArg = (target: PlanNode): void => {
          if (!this.#advice) return;
          for (const message of argByNonUnique(target, proofOf(frame), factsOf(frame))) {
            this.#emitAdvice({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") });
          }
          for (const message of derivedRoleAdvisories(target, factsOf(frame))) {
            this.#emitAdvice({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") });
          }
        };
        if (node.bucket) {
          const b = node.bucket;
          if (b.on.kind !== "col") return this.#at(["bucket", "on"], () => fail("E-TYPE", "resample needs a column for on."));
          const onCol = this.#at(["bucket", "on"], () => ex(b.on));
          const fillOpt = b.fill.stalenessCap ? { policy: b.fill.policy, stalenessCap: durationText(b.fill.stalenessCap) } : b.fill.policy;
          const stepText = durationText(b.every);
          if (b.every.kind === "fixed") {
            const ns = BigInt(b.every.ns);
            const outRt = bucketRt(onCol.rt, b.every, b.tz, false);
            const tickNs = 10n ** BigInt(9 - (outRt.precision ?? 0));
            if (ns % DAY === 0n && ns / DAY > INT64_MAX) fail("E-TYPE", `resample() step ${b.every.ns}ns exceeds Int64 days.`);
            if (ns % DAY !== 0n && ns / tickNs > INT128_MAX) fail("E-TYPE", `resample() step ${b.every.ns}ns exceeds Int128 ticks.`);
          }
          if (b.fill.stalenessCap && BigInt(b.fill.stalenessCap.ns) > INT128_MAX) {
            fail("E-TYPE", `resample() stalenessCap ${b.fill.stalenessCap.ns}ns exceeds Int128 nanoseconds.`);
          }
          const plainKeys = node.keys.every(([name, expr]) => expr.kind === "col" && expr.name === name);
          const checkCap = (measures: readonly Col[]): void => {
            if (b.fill.stalenessCap === undefined) return;
            const bad = measures.find((col) => /^(array|map|tuple|json|opaque)$/.test(col.rt.kind));
            if (bad) notYet(`Compiling resample() with stalenessCap on non-scalar measure ${bad.rt.text || bad.rt.kind} (${JSON.stringify(bad.name)})`, "ClickHouse cannot make an Array, Map, Tuple, or JSON column Nullable.");
          };
          if (plainKeys) {
            const resampled = frame.resample(stepText, {
              on: b.on.name,
              ...(node.keys.length ? { by: node.keys.map(([name]) => name) } : {}),
              ...(b.tz !== undefined ? { tz: b.tz } : {}),
              label: b.label,
              fill: fillOpt,
            }).agg(record(node.measures, "measures"));
            checkCap(resampled.cols.slice(1 + node.keys.length));
            for (let i = 0; i < node.keys.length; i++) this.#at(["keys", i, 1], () => ex(node.keys[i]![1]));
            const out = after(frame, node, resampled.cols);
            auditArg(resampled.node);
            return out;
          }
          const bucketOnly = frame.resample(stepText, { on: b.on.name, ...(b.tz !== undefined ? { tz: b.tz } : {}), label: b.label, fill: fillOpt }).agg(record(node.measures, "measures"));
          const keys = frame.select(record(node.keys, "keys")).cols;
          const measures = bucketOnly.cols.slice(1);
          checkCap(measures);
          const out = after(frame, node, [bucketOnly.cols[0]!, ...keys, ...measures]);
          auditArg({ ...(bucketOnly.node as Extract<PlanNode, { kind: "aggregate" }>), keys: node.keys });
          return out;
        }
        // The keys are row expressions and the measures reductions, each named once among them all.
        const keys = node.keys.length ? frame.select(record(node.keys, "keys")).cols : [];
        // Typed in their groups where there is no bucket: what a measure may be rests on the keys, a level
        // summed at one instant among them (decision 0057). The roles of the result are `after`'s.
        const grouped = node.keys.length > 0;
        if (node.modifier !== undefined) {
          const modName = node.modifier === "rollup" ? "withRollup" : "withCube";
          const g = frame.groupBy(record(node.keys, "keys"));
          const mod = node.modifier === "rollup" ? g.withRollup() : g.withCube();
          if (!node.measures.length) {
            const nullKeys = keys.map((col) => {
              if (col.rt.kind !== "any" && !SCALAR_KIND.test(col.rt.kind)) {
                fail("E-TYPE", `${modName}() cannot null-fill non-scalar group key ${JSON.stringify(col.name)} of type ${col.rt.text || col.rt.kind} (S8).`, {
                  suggestion: `Group by scalar columns when using ${modName}() (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).`,
                });
              }
              return Object.freeze({ name: col.name, rt: nullable(col.rt, true) });
            });
            return after(frame, node, nullKeys);
          }
          const built = mod.agg(record(node.measures, "measures"));
          const out = after(frame, node, built.cols);
          auditArg(built.node);
          return out;
        }
        const built = !node.measures.length && keys.length ? undefined : grouped ? frame.groupBy(record(node.keys, "keys")).agg(record(node.measures, "measures")) : frame.agg(record(node.measures, "measures"));
        const measures = built ? built.cols.slice(grouped ? node.keys.length : 0) : [];
        const out = after(frame, node, [...keys, ...measures]);
        if (built) auditArg(built.node);
        return out;
      }
      case "distinct": return frame.distinct();
      case "sort": {
        const out = frame.sortBy(...node.keys.map((key, i) => ({
          by: this.#at(["keys", i, "expr"], () => ex(key.expr)),
          dir: key.dir,
          nulls: key.nulls,
          ...(key.collate === undefined ? {} : { collate: key.collate }),
        })));
        if (this.#advice && out !== frame) {
          for (const message of argByNonUnique(out.node, proofOf(frame), factsOf(frame))) {
            this.#emitAdvice({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") });
          }
          for (const message of derivedRoleAdvisories(out.node, factsOf(frame))) {
            this.#emitAdvice({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") });
          }
        }
        return out;
      }
      case "limit": {
        const proof = proofOf(frame);
        if (this.#advice && !isInternalBoundLimit(node) && !limitTotal(proof, factsOf(frame))) {
          const sorted = proof.orderCols !== undefined;
          this.#emitAdvice({
            code: "A-NONUNIQUE-ORDER",
            message: sorted
              ? "Order before limit() is not proved total; tied rows may be truncated non-deterministically (S1, §8.4)."
              : "limit() has no preceding sortBy(); rows may be truncated in arbitrary order (S1, §8.4).",
            suggestion: sorted
              ? "Add a unique tie-breaking key to .sortBy(...), or declare tieBreakSeq / uniqueOrder / uniqueKeys roles covering the sort keys."
              : "Call .sortBy(...) ending with a unique key before .limit(), or use .topN(n, orderBy).",
          });
        }
        return frame.limit(node.n, { offset: node.offset });
      }
      case "limitBy": {
        const proof = proofOf(frame);
        if (this.#advice && !limitByTotal(node, proof, factsOf(frame))) {
          const sorted = proof.orderCols !== undefined;
          const isDedup = node.n === 1 && node.offset === 0;
          this.#emitAdvice({
            code: "A-NONUNIQUE-ORDER",
            message: isDedup
              ? sorted
                ? `Order before dedup() (limitBy(1)) is not proved total within ${listed(node.by)}; tied rows may be kept non-deterministically (S1, §8.4).`
                : `dedup() (limitBy(1)) on ${listed(node.by)} has no preceding sortBy(); an arbitrary row per key may be kept (S1, §8.4).`
              : sorted
                ? `Order before limitBy() is not proved total within ${listed(node.by)}; tied rows may be truncated non-deterministically (S1, §8.4).`
                : `limitBy() within ${listed(node.by)} has no preceding sortBy(); rows in each group may be truncated in arbitrary order (S1, §8.4).`,
            suggestion: isDedup
              ? sorted
                ? "Add a unique tie-breaking key to .sortBy(...), use .latestBy({ key, orderBy }), or declare tieBreakSeq / uniqueOrder roles."
                : "Call .sortBy(...) before .dedup(), or use .latestBy({ key, orderBy }) to pick a deterministic row per key."
              : sorted
                ? "Add a unique tie-breaking key to .sortBy(...), or declare tieBreakSeq / uniqueOrder roles covering the group and sort keys."
                : "Call .sortBy(...) ending with a unique key before .limitBy(), or use .topN(n, orderBy, { by }).",
          });
        }
        return frame.limitBy(node.n, { by: node.by, offset: node.offset });
      }
      case "annotate": return frame.withRoles(node.roles);
      // Laws, stated again in their order: one node, held to the frame they were stated on.
      case "expect": {
        const beforeCount = proofOf(frame).laws.length;
        const made = node.laws.reduce((m, { law, atLeast }) => m.expect({ law }, atLeast === "checked" ? { check: true } : atLeast === "assumed" ? { assume: true } : undefined), frame);
        const pending = proofOf(made).laws.slice(beforeCount).filter((entry) => entry.pending).map((entry) => entry.law);
        if (pending.length) this.pendingChecks.push({ source: node.source, laws: pending, cols: frame.cols });
        if (this.#advice) {
          for (const { law, atLeast } of node.laws) {
            if (law.kind !== "causal") continue;
            const res = checkCausalPlan(node.source, scanInfoFrom(this.#sources, DECLARED), {
              granularity: law.granularity,
              ...(law.allowLookahead ? { allowLookahead: law.allowLookahead } : {}),
              ...(law.recordedAsOf !== undefined ? { recordedAsOf: law.recordedAsOf } : {}),
              ...(law.vintagePolicy !== undefined ? { vintagePolicy: law.vintagePolicy } : {}),
            });
            for (const lag of res.assumedLags) {
              this.#emitAdvice({
                code: "A-ASSUMED-LAG",
                message: `Causal check (${law.granularity}) relies on assumedLag (${durationText(lag)}) rather than an explicit knownAt column (§8.2).`,
                suggestion: advisoryFixFor("A-ASSUMED-LAG"),
              });
            }
            if (atLeast === "assumed" && !res.certificate.ok) {
              const why = res.certificate.violations[0]?.reason ?? `plan contains ${res.certificate.opaque.length} opaque node(s)`;
              this.#emitAdvice({
                code: "A-NONCAUSAL",
                message: `Assumed law.causal(${JSON.stringify(law.granularity)}) bypasses causality finding: ${why}`,
                suggestion: advisoryFixFor("A-NONCAUSAL"),
              });
            }
          }
        }
        return made;
      }
      case "join": {
        const right = this.frame(node.right, stepPlace(nodePlace, "right"), stepPlace(nodeAdvPlace, "right"));
        const where = (leftNs: Fr["c"], rightNs: Fr["c"]): Ex[] => {
          this.#sides = { left: leftNs, right: rightNs };
          const prevSideOrigins = this.#sideOrigins;
          const prevSideFacts = this.#sideFacts;
          if (this.#advice && this.#curOrigins) {
            this.#sideOrigins = { left: this.#curOrigins, right: this.#origins.get(node.right) ?? new Map() };
          }
          if (this.#advice) {
            this.#sideFacts = { left: factsOf(frame), right: factsOf(right) };
          }
          try {
            return node.where.map((one, i) => this.#at(["where", i], () => this.ex(one, leftNs, true)));
          } finally {
            this.#sides = undefined;
            this.#sideOrigins = prevSideOrigins;
            this.#sideFacts = prevSideFacts;
          }
        };
        if (node.how === "cross") {
          return frame.crossJoin(right, { where, suffix: node.rightSuffix });
        }
        const joined = frame.join(right, {
          on: node.on,
          how: node.how,
          where,
          suffix: node.rightSuffix,
          nullsEqual: node.nullsEqual,
          expect: node.expect,
          validate: node.validate,
          ...(node.knownAt ? { knownAt: "later" } : {}),
          ...(node.recordedAt ? { recordedAt: "later" } : {}),
        });
        // The columns a plan that arrived as data names are the ones the two sides' roles say (decision 0062).
        const said = (joined.node as { knownAt?: readonly string[] }).knownAt;
        if (node.knownAt && (said?.[0] !== node.knownAt[0] || said?.[1] !== node.knownAt[1])) fail("E-ROLE", `Join knownAt specifies [${JSON.stringify(node.knownAt[0])}, ${JSON.stringify(node.knownAt[1])}], which does not match the input roles [${JSON.stringify(said?.[0])}, ${JSON.stringify(said?.[1])}].`, { suggestion: 'Match the left and right knownAt columns declared on the input frames (as written by join({ knownAt: "later" })).' });
        const saidRec = (joined.node as { recordedAt?: readonly string[] }).recordedAt;
        if (node.recordedAt && (saidRec?.[0] !== node.recordedAt[0] || saidRec?.[1] !== node.recordedAt[1])) fail("E-ROLE", `Join recordedAt specifies [${JSON.stringify(node.recordedAt[0])}, ${JSON.stringify(node.recordedAt[1])}], which does not match the input roles [${JSON.stringify(saidRec?.[0])}, ${JSON.stringify(saidRec?.[1])}].`, { suggestion: 'Match the left and right recordedAt columns declared on the input frames (as written by join({ recordedAt: "later" })).' });
        // Keys of two types are compared once each is written as a key both share, which compares as eq does (S27).
        for (const key of node.on) {
          const mineCol = frame.cols.find((col) => col.name === key);
          const theirsCol = right.cols.find((col) => col.name === key);
          if (!mineCol || !theirsCol) continue;
          const [mine, theirs] = [mineCol.rt, theirsCol.rt];
          const meanwhile = joinKeys(mine, theirs);
          if (typeof meanwhile === "string") notYet(`Compiling a join on the key ${JSON.stringify(key)}, which is ${mine.text === theirs.text ? mine.text : `${mine.text} on the left and ${theirs.text} on the right`}`, meanwhile);
          if (node.how === "full") {
            const merged = fullKeyType(mine, theirs);
            if (typeof merged === "string") notYet(`Compiling a full join on the key ${JSON.stringify(key)}, which is ${mine.text} on the left and ${theirs.text} on the right`, merged);
          }
        }
        this.#checkKeySchemes(factsOf(frame), factsOf(right), node.on, "Join");
        // Opaque columns have no known empty default or JS value representation; Array/Map/Tuple/JSON stay non-nullable with ClickHouse empty defaults (S8, decision 0178).
        const heldRight = (node.how === "left" || node.how === "full") && right.cols.find((col) => !node.on.includes(col.name) && col.rt.kind === "opaque");
        if (heldRight) notYet(`Compiling a ${node.how} join that carries ${heldRight.rt.text} from its right side, as the column ${JSON.stringify(heldRight.name)}`, "Select only the right-side columns needed, or use an inner join: opaque types have no known empty default for unmatched outer-join rows (S8, decision 0178).");
        const heldLeft = node.how === "full" && frame.cols.find((col) => !node.on.includes(col.name) && col.rt.kind === "opaque");
        if (heldLeft) notYet(`Compiling a full join that carries ${heldLeft.rt.text} from its left side, as the column ${JSON.stringify(heldLeft.name)}`, "Select only the left-side columns needed, or use an inner join: opaque types have no known empty default for unmatched outer-join rows (S8, decision 0178).");
        // An inner, left or full join whose right side has no uniqueness evidence for its keys is advised so (S7): an expect of 1:1 or m:1,
        // a validation of the right side (expect !== "1:m"), or what the right side proves or its roles say (§8.4).
        // On a full join (unless expect is "1:1") or an unvalidated 1:m join, a left side lacking uniqueness evidence can also duplicate
        // right-side rows, so advise A-FANOUT for left-side fan-out as well. A semi or an anti join repeats no row (decision 0051).
        const validatesLeft = node.validate && (node.expect === "1:1" || node.expect === "1:m");
        const validatesRight = node.validate && node.expect !== "1:m";
        if (this.#advice && (node.how === "inner" || node.how === "left" || node.how === "full")) {
          const rightFanout = node.expect !== "1:1" && node.expect !== "m:1" && !validatesRight && !meets(node, proofOf(right), factsOf(right));
          const leftFanout = (node.how === "full" ? node.expect !== "1:1" : node.expect === "1:m") && !validatesLeft && !meets(node, proofOf(frame), factsOf(frame));
          if (rightFanout && leftFanout) {
            this.#emitAdvice({ code: "A-FANOUT", message: `Join keys ${listed(node.on)} have no uniqueness evidence on either side, so both left- and right-side rows may be duplicated on fan-out (S7).`, suggestion: advisoryFixFor("A-FANOUT") });
          } else if (rightFanout) {
            this.#emitAdvice({ code: "A-FANOUT", message: `Right-side join keys ${listed(node.on)} have no uniqueness evidence, so left-side rows may be duplicated on fan-out (S7).`, suggestion: advisoryFixFor("A-FANOUT") });
          } else if (leftFanout) {
            this.#emitAdvice({ code: "A-FANOUT", message: `Left-side join keys ${listed(node.on)} have no uniqueness evidence, so right-side rows may be duplicated on fan-out (S7).`, suggestion: advisoryFixFor("A-FANOUT") });
          }
        }
        if (validatesLeft) {
          this.pendingChecks.push({
            source: node.left,
            laws: [{ kind: "unique", keys: node.on.map((k) => ident(k)) }],
            ignoreNullKeys: !node.nullsEqual,
            join: Object.freeze({ side: "left", keys: Object.freeze([...node.on]) }),
          });
        }
        if (validatesRight) {
          this.pendingChecks.push({
            source: node.right,
            laws: [{ kind: "unique", keys: node.on.map((k) => ident(k)) }],
            ignoreNullKeys: !node.nullsEqual,
            join: Object.freeze({ side: "right", keys: Object.freeze([...node.on]) }),
          });
        }
        return joined;
      }
      case "asofJoin": {
        const right = this.frame(node.right, stepPlace(nodePlace, "right"), stepPlace(nodeAdvPlace, "right"));
        const rightOnly = <T>(fn: () => T): T => {
          this.#sides = { left: frame.c, right: right.c };
          const prevSideFacts = this.#sideFacts;
          if (this.#advice) this.#sideFacts = { left: factsOf(frame), right: factsOf(right) };
          try {
            return fn();
          } finally {
            this.#sides = undefined;
            this.#sideFacts = prevSideFacts;
          }
        };
        let tieBreakSpecs: readonly (string | { readonly by: string; readonly dir: "asc" | "desc"; readonly nulls: "first" | "last" })[] | undefined;
        if (Array.isArray(node.tieBreak)) {
          if (!node.tieBreak.length) fail("E-TYPE", "asofJoin tieBreak needs at least one column.");
          const boundKeys = rightOnly(() =>
            node.tieBreak === "unique"
              ? []
              : node.tieBreak.map((k, i) =>
                  this.#at(["tieBreak", i], () => {
                    if (sidesOf(k.expr).has("left")) fail("E-NAME", "asofJoin tieBreak may only reference columns of the right side.");
                    const by = this.#at(["expr"], () => this.ex(k.expr, right.c, false));
                    if (k.collate !== undefined && by.rt.kind !== "string" && by.rt.kind !== "any") {
                      fail("E-TYPE", `collate (${JSON.stringify(k.collate)}) requires a String sort key, not ${by.rt.text || by.rt.kind} (S19).`);
                    }
                    return { by, dir: k.dir, nulls: k.nulls, ...(k.collate === undefined ? {} : { collate: k.collate }) };
                  }),
                ),
          );
          if (boundKeys.some((k) => k.collate !== undefined)) {
            notYet("Compiling asofJoin() with collate in tieBreak", "ClickHouse argMax/argMin tuple ordering does not support COLLATE (S19).");
          }
          for (let i = 1; i < boundKeys.length; i++) {
            const k = boundKeys[i]!;
            if (k.dir !== boundKeys[0]!.dir && !(/^(int|float|decimal|bool|date|time|enum)$/.test(k.by.rt.kind) || k.by.rt.text === "IPv4")) {
              notYet(
                `Compiling asofJoin() with mixed sort directions in tieBreak (column of type ${k.by.rt.text || "unknown"} opposes the first key's direction)`,
                "Use the same sort direction for that key as the first key, or reverse all keys.",
              );
            }
          }
          if (node.tieBreak.every((k) => k.expr.kind === "col")) {
            tieBreakSpecs = node.tieBreak.map((k) => {
              const name = (k.expr as Extract<Node, { kind: "col" }>).name;
              return k.dir === "asc" && k.nulls === "last" ? name : { by: name, dir: k.dir, nulls: k.nulls };
            });
          }
        }
        const validateMatch = node.validate
          ? {
              as: node.validate.statusAs,
              valid: () =>
                rightOnly(() =>
                  this.#at(["validate", "valid"], () => {
                    if (sidesOf(node.validate!.valid).has("left")) fail("E-NAME", "asofJoin validateMatch may only reference columns of the right side.");
                    return this.ex(node.validate!.valid, right.c, true);
                  }),
                ),
            }
          : undefined;
        let boundRecordedAt:
          | { readonly left: string; readonly right: string; readonly allowExact?: boolean }
          | { readonly right: string; readonly cutoff: Ex | Placeholder; readonly allowExact?: boolean }
          | undefined;
        if (node.recordedAt) {
          if ("left" in node.recordedAt) {
            boundRecordedAt = { left: node.recordedAt.left, right: node.recordedAt.right, allowExact: node.recordedAt.allowExact };
          } else {
            const recSpec = node.recordedAt;
            const rRecCol = right.cols.find((c) => c.name === recSpec.right);
            if (!rRecCol) fail("E-NAME", `There is no column ${JSON.stringify(recSpec.right)}.`);
            const cutoffEx = rightOnly(() =>
              this.#at(["recordedAt", "cutoff"], () => {
                if (untyped(recSpec.cutoff)) {
                  if (recSpec.cutoff.kind === "param") this.compared.add(recSpec.cutoff.name);
                  return this.#use(recSpec.cutoff, rRecCol.rt, false, false);
                }
                return this.ex(recSpec.cutoff, right.c, false);
              }),
            );
            boundRecordedAt = { right: recSpec.right, cutoff: cutoffEx, allowExact: recSpec.allowExact };
          }
        }
        const builtAsof = frame.asofJoin(right, {
          on: node.on,
          time: node.time,
          how: node.how,
          direction: node.direction,
          allowExact: node.allowExact,
          ...(node.tolerance ? { tolerance: durationText(node.tolerance) } : {}),
          tieBreak: node.tieBreak === "unique" ? "unique" : (tieBreakSpecs ?? "unique"),
          ...(validateMatch ? { validateMatch } : {}),
          ...(boundRecordedAt ? { recordedAt: boundRecordedAt } : {}),
          suffix: node.rightSuffix,
        });
        const joined = node.tieBreak === "unique" || tieBreakSpecs ? builtAsof : after(frame, node, builtAsof.cols, [right]);
        for (const key of node.on) {
          const [mine, theirs] = [frame.cols.find((col) => col.name === key)!.rt, right.cols.find((col) => col.name === key)!.rt];
          const meanwhile = joinKeys(mine, theirs);
          if (typeof meanwhile === "string") notYet(`Compiling an as-of join on the key ${JSON.stringify(key)}, which is ${mine.text === theirs.text ? mine.text : `${mine.text} on the left and ${theirs.text} on the right`}`, meanwhile);
        }
        this.#checkKeySchemes(factsOf(frame), factsOf(right), node.on, "Asof join");
        const held = node.how === "left" && right.cols.find((col) => !node.on.includes(col.name) && col.rt.kind === "opaque");
        if (held) notYet(`Compiling a left as-of join that carries ${held.rt.text} from its right side, as the column ${JSON.stringify(held.name)}`, "Select only the right-side columns needed, or use an inner join: opaque types have no known empty default for unmatched outer-join rows (S8, decision 0178).");
        if (node.tieBreak !== "unique" && !asofPicksUnique(node, proofOf(right), factsOf(right))) {
          this.fallbackTieBreak.add(node);
          this.#emitAdvice({
            code: "A-NONUNIQUE-ORDER",
            message: `asofJoin() keys ${listed([...node.on, node.time[1]])} and tieBreak have no uniqueness proof on the right side; all right columns are appended as a deterministic fallback tie-break (S10, S20).`,
            suggestion: advisoryFixFor("A-NONUNIQUE-ORDER"),
          });
        }
        return joined;
      }
      case "latestBy": {
        const keyNames = node.key.map((k, i) =>
          this.#at(["key", i], () => {
            if (k.kind !== "col") fail("E-TYPE", "latestBy key must be a column name.");
            this.ex(k, frame.c, false);
            return k.name;
          }),
        );
        const orderKeys = node.orderBy.map((k, i) => ({
          by: this.#at(["orderBy", i, "expr"], () => this.ex(k.expr, frame.c, false)),
          dir: k.dir,
          nulls: k.nulls,
          ...(k.collate === undefined ? {} : { collate: k.collate }),
        }));
        if (!orderKeys.length) fail("E-TYPE", "latestBy() requires at least one orderBy key.");
        for (let i = 1; i < orderKeys.length; i++) {
          const k = orderKeys[i]!;
          if (k.dir !== orderKeys[0]!.dir && !(/^(int|float|decimal|bool|date|time|enum)$/.test(k.by.rt.kind) || k.by.rt.text === "IPv4")) {
            notYet(
              `Compiling latestBy() with mixed sort directions in orderBy (column of type ${k.by.rt.text || "unknown"} opposes the first key's direction)`,
              "Use the same sort direction for that key as the first key, or reverse all keys.",
            );
          }
        }
        if (!picksUnique(node, proofOf(frame), factsOf(frame))) {
          this.fallbackTieBreak.add(node);
          this.#emitAdvice({
            code: "A-NONUNIQUE-ORDER",
            message: `latestBy() key ${listed(keyNames)} and orderBy have no uniqueness proof; all output columns are appended as a deterministic fallback tie-break (S10).`,
            suggestion: advisoryFixFor("A-NONUNIQUE-ORDER"),
          });
        }
        const built = frame.latestBy({ key: keyNames, orderBy: orderKeys });
        if (orderKeys.some((k) => k.collate !== undefined)) {
          notYet("Compiling latestBy() with collate in orderBy", "ClickHouse argMax/argMin tuple ordering does not support COLLATE (S19).");
        }
        return built;
      }
      case "explode":
        return frame.explode(node.column, { as: node.as, outer: node.outer });
      case "unpivot":
        return frame.unpivot({ columns: node.columns, nameAs: node.nameAs, valueAs: node.valueAs });
      case "union": {
        const inputsPlace = stepPlace(nodePlace, "inputs");
        const transparent = isWithTotalsUnion(node);
        const inputsAdvPlace = transparent ? nodeAdvPlace : stepPlace(nodeAdvPlace, "inputs");
        const others = node.inputs.slice(1).map((inp, i) => this.frame(inp, stepPlace(inputsPlace, i + 1), transparent ? nodeAdvPlace : stepPlace(inputsAdvPlace, i + 1)));
        const made = node.byName
          ? others.length === 1 && node.allowMissing === false
            ? frame.unionByName(others[0]!, { allowMissing: false })
            : node.allowMissing === false
              ? frame.unionByName(...others, { allowMissing: false })
              : frame.unionByName(...others)
          : frame.union(...others);
        if (this.#advice && !transparent) {
          const branches = [frame, ...others];
          for (const col of made.cols) {
            const schemes = new Set<string>();
            let hasUnbranded = false;
            for (const branch of branches) {
              if (node.byName && !branch.cols.some((c) => c.name === col.name)) continue;
              const bRoles = factsOf(branch).roles;
              if (bRoles.concordance) continue;
              const id = bRoles.identifiers?.find(([c]) => c === col.name)?.[1];
              if (id && "scheme" in id) schemes.add(id.scheme);
              else hasUnbranded = true;
            }
            if (schemes.size > 1 || (schemes.size === 1 && hasUnbranded)) {
              const detail =
                schemes.size > 1
                  ? `branches with differing identifier schemes (${[...schemes].map((s) => JSON.stringify(s)).join(" vs ")})`
                  : `identifier scheme ${JSON.stringify([...schemes][0]!)} with an unbranded branch`;
              this.#emitAdvice({
                code: "A-SCHEME-MISMATCH",
                message: `Union column ${JSON.stringify(col.name)} aligns ${detail} (§8.1).`,
                suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
              });
            }
          }
        }
        return made;
      }
      default: return notYet(`Compiling ${node.kind}()`);
    }
  }
}

/** Parameter schema and validation metadata extracted by Pass 1 for plan-template caching (#711). */
export interface ParamSchema {
  readonly user: ReadonlyMap<string, UserParam>;
  readonly inlineParams: ReadonlyMap<string, InlineParamInfo>;
  readonly compared: ReadonlySet<string>;
  readonly paramAt: ReadonlyMap<string, { readonly verb?: number; readonly place: Place; readonly advPlace: Place; readonly node?: PlanNode }>;
  readonly optionalNames: readonly string[];
}

/** Compact collision-free presence signature for optional parameters (S26): 0=absent/flagged, 1=undefined/omitted, 2=bound. */
export function optionalPresenceKey(optionalNames: readonly string[], bindings: ReadonlyMap<string, unknown>): string {
  if (optionalNames.length === 0) return "";
  let key = "";
  for (let i = 0; i < optionalNames.length; i++) {
    const name = optionalNames[i]!;
    if (!bindings.has(name)) key += "0";
    else if (bindings.get(name) === undefined) key += "1";
    else key += "2";
  }
  return key;
}

function resolveBindings(
  schema: ParamSchema,
  bindings: ReadonlyMap<string, unknown>,
  allowUnused: boolean,
  onBound?: (
    name: string,
    info: UserParam,
    value: BoundParam["value"],
    loc: { readonly verb?: number; readonly place: Place; readonly advPlace: Place; readonly node?: PlanNode } | undefined,
  ) => void,
  freeze = false,
): {
  readonly omitted: Set<string>;
  readonly flagged: Set<string>;
  readonly params: BoundParam[];
  readonly unbound: ParamInfo[];
  readonly inlineCount: number;
} {
  const { user, inlineParams, compared, paramAt } = schema;
  if (!allowUnused) {
    for (const name of bindings.keys()) {
      if (!user.has(name) && !inlineParams.has(name)) {
        const near = nearest(name, [...user.keys(), ...inlineParams.keys()]);
        fail("E-PARAM", `Unknown parameter ${JSON.stringify(name)}: the plan does not reference it (S26).`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
      }
    }
  }
  const omitted = new Set<string>();
  const flagged = new Set<string>();
  const params: BoundParam[] = [];
  const unbound: ParamInfo[] = [];
  const pushParam = (name: string, type: string, value: BoundParam["value"]): void => {
    const p: BoundParam = { name, type, value };
    params.push(freeze ? freezeParam(p) : p);
  };
  const pushUnbound = (info: ParamInfo): void => {
    unbound.push(freeze ? Object.freeze(info) : info);
  };
  for (const [name, spec] of inlineParams) {
    const value = bindings.get(name);
    if (value === undefined) pushUnbound({ name, type: spec.type, required: true, many: false });
    else pushParam(name, spec.type, canonicalizeInlineRows(value, spec.columns, `Inline parameter ${JSON.stringify(name)}`));
  }
  const inlineCount = params.length;
  for (const [name, info] of user) {
    const value = bindings.get(name);
    const what = `Parameter ${JSON.stringify(name)}`;
    const loc = paramAt.get(name);
    try {
      if (value === null) fail("E-TYPE", `Cannot bind null to parameter ${JSON.stringify(name)}; test for NULL with isNull() instead (S26).`);
      if (value === undefined) {
        // Bound to `undefined`, an optional parameter is omitted here. Left unbound, it is omitted or not by whoever runs the query.
        if (info.optional && bindings.has(name)) omitted.add(name);
        else {
          if (info.optional) flagged.add(name);
          pushUnbound({ name, type: info.type, required: !info.optional, many: info.many });
        }
      } else if (info.many) {
        if (!Array.isArray(value)) fail("E-TYPE", `${what} expects an array of values.`);
        const items = (value as unknown[]).map((item) => canonical(item, info.rt, what));
        for (const item of items) noNaN(item, info.rt, `Element of parameter ${JSON.stringify(name)}`);
        pushParam(name, info.type, info.rt.kind === "float" ? bothZeros(items as string[]) : items);
      } else {
        const canon = canonical(value, info.rt, what);
        pushParam(name, info.type, canon);
        if (compared.has(name)) noNaN(canon, info.rt, what);
      }
      if (value !== undefined && onBound) onBound(name, info, params.at(-1)!.value, loc);
    } catch (err) {
      attachErrorLocation(err, loc?.verb, loc && placePath(loc.place));
      throw err;
    }
  }
  return { omitted, flagged, params, unbound, inlineCount };
}

function bindWithSchema(root: PlanNode, sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>, advice?: Advisory[], allowUnused = false, extraDicts?: readonly ResolvedDictionary[], initialCapped = false): { readonly bound: Bound; readonly schema: ParamSchema } {
  compiles(root, true);
  placesWindows(root);
  const adviceOrigins = advice ? new WeakMap<Advisory, string>() : undefined;
  const structIds = advice ? computeStructuralIds(root) : undefined;
  const binder = new Binder(sources, advice, extraDicts, adviceOrigins, structIds);
  const frame = runWithBinderLocation(() => binder.frame(root));
  // An order that is not total, a law that is not proved (spec §8.3, §8.4); then what has no lowering yet, by name.
  const rawProof = proofOf(frame);
  if (rawProof.refused) throw rawProof.refused;
  let proof = rawProof;
  if (binder.subProofs.length) {
    const laws = [...rawProof.laws];
    const entries = [...rawProof.entries];
    const seenLaws = new Set(laws.map((l) => `${canonicalText(l.law)}\0${l.verdict}`));
    for (const sp of binder.subProofs) {
      for (const { verb: _verb, ...law } of sp.laws) {
        const k = `${canonicalText(law.law)}\0${law.verdict}`;
        if (!seenLaws.has(k)) {
          seenLaws.add(k);
          laws.push(law);
        }
      }
      for (const { verb: _verb, ...entry } of sp.entries) {
        if (!entries.some((one) => one.verdict === entry.verdict && one.source === entry.source && one.what === entry.what)) {
          entries.push(entry);
        }
      }
    }
    proof = Object.freeze({ ...rawProof, laws: Object.freeze(laws), entries: Object.freeze(entries) });
  }
  compiles(root, false, binder.uniqueOrdered);
  const { cols } = frame;
  const { user } = binder;
  const optionalNames: string[] = [];
  for (const [name, info] of user) {
    if (info.optional) optionalNames.push(name);
  }
  optionalNames.sort();
  const schema: ParamSchema = Object.freeze({
    user,
    inlineParams: binder.inlineParams,
    compared: binder.compared,
    paramAt: binder.paramAt,
    optionalNames: Object.freeze(optionalNames),
  });
  const { omitted, flagged, params, unbound } = resolveBindings(
    schema,
    bindings,
    allowUnused,
    advice
      ? (name, info, val, loc) => {
          const obsEntry = binder.paramObs.get(name);
          binder.declared(info.rt, val, obsEntry?.list, undefined, undefined, false, obsEntry?.advPlace ?? loc?.advPlace, obsEntry?.node ?? loc?.node);
          for (const check of binder.paramDomains.get(name) ?? []) {
            binder.declared(info.rt, val, undefined, check.domain, check.op, true, check.advPlace, check.node);
          }
        }
      : undefined,
  );
  if (advice) {
    for (const entry of proof.entries) {
      if (entry.source !== "model") continue;
      const bp = branchPathOf(entry.path);
      advice.push(
        Object.freeze({
          code: "A-MODEL-ASSUMPTION",
          message: entry.what,
          ...(bp ? { path: bp } : {}),
          ...(entry.verb !== undefined ? { verb: entry.verb } : {}),
          suggestion: advisoryFixFor("A-MODEL-ASSUMPTION"),
        }),
      );
      if (/\bnon-?causal\b/i.test(entry.what)) {
        advice.push(
          Object.freeze({
            code: "A-NONCAUSAL",
            message: entry.what,
            ...(bp ? { path: bp } : {}),
            ...(entry.verb !== undefined ? { verb: entry.verb } : {}),
            suggestion: advisoryFixFor("A-NONCAUSAL"),
          }),
        );
      }
    }
    advisePlan(root, sources, advice, omitted, flagged, binder.seen, undefined, initialCapped, [], adviceOrigins, structIds);
    dedupeAdvisories(advice, adviceOrigins);
  }
  return {
    bound: { root, sources, cols, user, omitted, flagged, params, unbound, facts: factsOf(frame), proof, seen: binder.seen, pendingChecks: binder.pendingChecks, fallbackTieBreak: binder.fallbackTieBreak, dicts: binder.dicts },
    schema,
  };
}

/**
 * Pass 1 (spec §10): the plan bound to the schemas of its tables and to its bindings, and typed. Every error a
 * plan can have is found here, with the code spec §13 names for it, and what has no lowering yet refuses here
 * by name. `advice`, when given, is filled with what `advise()` reports. It changes nothing that is bound.
 */
export function bind(root: PlanNode, sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>, advice?: Advisory[], allowUnused = false, extraDicts?: readonly ResolvedDictionary[], initialCapped = false): Bound {
  return bindWithSchema(root, sources, bindings, advice, allowUnused, extraDicts, initialCapped).bound;
}

const EWM_LARGE_ROWS = 100_000n;
const GRANULE_ROWS = 8_192n;

function planChildren(node: PlanNode): readonly PlanNode[] {
  if ("source" in node) return [node.source];
  if (node.kind === "join" || node.kind === "asofJoin") return [node.left, node.right];
  if (node.kind === "union") return node.inputs;
  return [];
}

function planChildSteps(node: PlanNode, path: NodePath): readonly (readonly [PlanNode, NodePath])[] {
  if ("source" in node) return [[node.source, [...path, "source"]]];
  if (node.kind === "join" || node.kind === "asofJoin") return [[node.left, [...path, "left"]], [node.right, [...path, "right"]]];
  if (node.kind === "union") {
    if (isWithTotalsUnion(node)) return node.inputs.map((inp) => [inp, path] as const);
    return node.inputs.map((inp, i) => [inp, [...path, "inputs", i]] as const);
  }
  return [];
}

/** Compute deterministic O(N) bottom-up structural IDs across a plan and all nested subqueries (L12, L13, decision 0226). */
function computeStructuralIds(root: PlanNode): ReadonlyMap<PlanNode, string> {
  const ids = new Map<PlanNode, string>();
  const intern = new Map<string, string>();
  const state = new WeakMap<PlanNode, number>();
  const stack: PlanNode[] = [root];
  while (stack.length) {
    const cur = stack[stack.length - 1]!;
    const st = state.get(cur) ?? 0;
    if (st === 2) {
      stack.pop();
      continue;
    }
    if (st === 0) {
      state.set(cur, 1);
      for (const child of planChildren(cur)) {
        if ((state.get(child) ?? 0) === 0) stack.push(child);
      }
      const subs: PlanNode[] = [];
      exprSubplans(cur, subs);
      for (const sp of subs) {
        if ((state.get(sp) ?? 0) === 0) stack.push(sp);
      }
      continue;
    }
    stack.pop();
    state.set(cur, 2);
    const kids = planChildren(cur).map((k) => ids.get(k)!);
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
      if (k !== "source" && k !== "left" && k !== "right" && k !== "inputs") own[k] = v;
    }
    const key = canonicalText([kids, own]);
    let id = intern.get(key);
    if (id === undefined) {
      id = `p${intern.size}`;
      intern.set(key, id);
    }
    ids.set(cur, id);
  }
  return ids;
}

function exprHasKind(root: Node, predicate: (obj: Record<string, unknown>) => boolean): boolean {
  const stack: unknown[] = [root];
  const visited = new WeakSet<object>();
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || visited.has(cur)) continue;
    visited.add(cur);
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (predicate(obj)) return true;
    if (obj["kind"] === "subquery") continue;
    if (obj["kind"] === "inSubquery") {
      stack.push(obj["arg"]);
      continue;
    }
    const vals = Object.values(obj);
    for (let i = vals.length - 1; i >= 0; i--) {
      const v = vals[i];
      if (v !== null && typeof v === "object") stack.push(v);
    }
  }
  return false;
}

/** Iteratively walk an expression AST to visit every nested `window` node (L13 stack-safe), stopping early if `onWindow` returns true. */
function visitWindows(root: Node, onWindow: (win: Extract<Node, { kind: "window" }>) => boolean): boolean {
  const stack: unknown[] = [root];
  const visited = new WeakSet<object>();
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || visited.has(cur)) continue;
    visited.add(cur);
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj["kind"] === "subquery") continue;
    if (obj["kind"] === "inSubquery") {
      stack.push(obj["arg"]);
      continue;
    }
    if (obj["kind"] === "window") {
      if (onWindow(obj as Extract<Node, { kind: "window" }>)) return true;
      continue;
    }
    const vals = Object.values(obj);
    for (let i = vals.length - 1; i >= 0; i--) {
      const v = vals[i];
      if (v !== null && typeof v === "object") stack.push(v);
    }
  }
  return false;
}

function stageWindowExprs(node: PlanNode, omitted: ReadonlySet<string>): readonly Node[] | undefined {
  if (node.kind === "project") return node.exprs.map(([, expr]) => expr);
  if (node.kind === "filter") {
    const out: Node[] = [];
    for (const pred of node.predicates) {
      const kept = keep(pred, omitted);
      if (kept) out.push(kept);
    }
    return out;
  }
  if (node.kind === "sort") return node.keys.map((k) => k.expr);
  return undefined;
}

/**
 * If `node` is the internal `union()` emitted by `withTotals()` (or `summarize({ totals: true })`, decision 0188),
 * returns the parent node on the grand-total branch whose `.source` duplicates the detail branch's pre-aggregation
 * subplan, so `A-CTE-RESCAN` ignores the internal self-union while preserving L15 canonical IR round-tripping.
 */
function withTotalsSkipParent(node: PlanNode, nodeId: ReadonlyMap<PlanNode, number>): PlanNode | undefined {
  if (node.kind !== "union" || node.inputs.length !== 2) return undefined;
  const [left, right] = node.inputs;
  if (!left || !right || left.kind !== "project" || left.mode !== "select" || right.kind !== "project" || right.mode !== "select") {
    return undefined;
  }
  const dynamicTotals = node.byName === true && node.allowMissing !== false;
  if (dynamicTotals) {
    if (left.exprs.length <= right.exprs.length || right.exprs.length < 2) return undefined;
  } else {
    if (node.byName || left.exprs.length !== right.exprs.length || left.exprs.length < 2) return undefined;
  }
  const lastL = left.exprs.at(-1)!;
  const lastR = right.exprs.at(-1)!;
  if (!/^__chdf_is_total_*$/.test(lastL[0]) || lastR[0] !== lastL[0]) return undefined;
  if (lastL[1].kind !== "lit" || lastL[1].type !== "UInt8" || lastL[1].value !== "0") return undefined;
  if (lastR[1].kind !== "lit" || lastR[1].type !== "UInt8" || lastR[1].value !== "1") return undefined;
  if (!dynamicTotals && !right.exprs.some(([, e]) => e.kind === "lit" && e.value === null)) return undefined;
  let dCur: PlanNode = left.source;
  while (dCur.kind === "project" || dCur.kind === "filter" || dCur.kind === "sort" || dCur.kind === "limit" || dCur.kind === "annotate" || dCur.kind === "expect") {
    dCur = dCur.source;
  }
  if (dCur.kind !== "aggregate" || (dCur.keys.length === 0 && dCur.bucket === null)) return undefined;
  let gCur: PlanNode = right.source;
  while (gCur.kind === "project" || gCur.kind === "annotate" || gCur.kind === "expect") {
    gCur = gCur.source;
  }
  if (gCur.kind !== "aggregate" || gCur.keys.length !== 0 || gCur.bucket !== null) return undefined;
  const dSrcIds = new Set<number>();
  const dDirectId = nodeId.get(dCur.source);
  if (dDirectId !== undefined) dSrcIds.add(dDirectId);
  // summarize({ every, by: ["rel.col" | computed], totals: true }) assigns computed group keys onto `preAgg` before resample().agg() on the detail branch only.
  if (dCur.source.kind === "project" && dCur.source.mode === "assign" && !dCur.source.exprs.some(([, e]) => exprHasWindowOrShift(e))) {
    const preAssignId = nodeId.get(dCur.source.source);
    if (preAssignId !== undefined) dSrcIds.add(preAssignId);
  }
  if (dSrcIds.size === 0) return undefined;
  const gSrcId = nodeId.get(gCur.source);
  if (gSrcId !== undefined && dSrcIds.has(gSrcId)) return gCur;
  if (dCur.dropNullKeys && gCur.source.kind === "filter") {
    const gFilterSrcId = nodeId.get(gCur.source.source);
    if (gFilterSrcId !== undefined && dSrcIds.has(gFilterSrcId)) return gCur.source;
  }
  return undefined;
}

const exprHasEwm = (root: Node): boolean => exprHasKind(root, (obj) => obj["kind"] === "agg" && obj["kernel"] === "ewm");
const exprHasWindowOrShift = (root: Node): boolean => exprHasKind(root, (obj) => obj["kind"] === "window" || obj["kind"] === "shift");

function exactLargeKernel(root: Node): "nunique" | "quantile" | "quantiles" | undefined {
  let found: "nunique" | "quantile" | "quantiles" | undefined;
  exprHasKind(root, (obj) => {
    if (
      obj["kind"] === "agg" &&
      (obj["kernel"] === "nunique" || obj["kernel"] === "quantile" || obj["kernel"] === "quantiles") &&
      (obj["options"] as { approx?: boolean } | undefined)?.approx !== true
    ) {
      found = obj["kernel"] as "nunique" | "quantile" | "quantiles";
      return true;
    }
    return false;
  });
  return found;
}

type LcFilterState = { eq: number; other: number; reported: boolean };

/** Plan-level cost advisories: repeated subplans / self-joins (A-CTE-RESCAN, E9, §3.1), unpartitioned or large ewm (A-EWM-LARGE, §17), exact nunique/quantile over large inputs (A-EXACT-LARGE, §13), redundant LowCardinality key filters (A-LC-REDUNDANT-KEY, §17), and Pass-2 scan/join advisories (A-KEY-FILTER, A-KEY-WRAPPED, A-WIDE-STRING, A-RIGHT-UNFILTERED, A-FINAL-LARGE, §13). Strictly O(N) over the plan tree (L13). */
function advisePlan(
  root: PlanNode,
  sources: ReadonlyMap<string, readonly Col[]>,
  advice: Advisory[],
  omitted: ReadonlySet<string>,
  flagged: ReadonlySet<string>,
  seen: Seen,
  visitedSub: Set<string> = new Set(),
  initialCapped = false,
  basePath: NodePath = [],
  adviceOrigins?: WeakMap<Advisory, string>,
  structIds?: ReadonlyMap<PlanNode, string>,
): void {
  const rootSig = `${branchPathOf(basePath)?.join(".") ?? ""}\0${structIds?.get(root) ?? ""}`;
  visitedSub.add(rootSig);
  const pushAdv = (adv: Omit<Advisory, "path">, path: NodePath, originNode?: PlanNode): void => {
    const bp = branchPathOf(path);
    const frozen: Advisory = Object.freeze(bp ? { ...adv, path: bp } : { ...adv });
    const oid = originNode ? structIds?.get(originNode) : undefined;
    if (oid !== undefined && adviceOrigins) adviceOrigins.set(frozen, oid);
    advice.push(frozen);
  };
  const order: PlanNode[] = [];
  const stack: PlanNode[] = [root];
  while (stack.length) {
    const cur = stack.pop()!;
    order.push(cur);
    for (const child of planChildren(cur)) stack.push(child);
  }
  order.reverse();

  const intern = new Map<string, number>();
  const nodeId = new Map<PlanNode, number>();
  const idCount = new Map<number, number>();
  const scans = new Map<PlanNode, ReadonlySet<string>>();
  const maxRows = new Map<PlanNode, bigint | undefined>();
  const originsByNode = new Map<PlanNode, ReadonlyMap<string, ColumnOrigin | undefined>>();
  const lcStages = new Map<PlanNode, Map<string, LcFilterState>>();
  const lcAlerts = new Map<PlanNode, ColumnOrigin[]>();

  const lcKeyOrigin = (origins: ReadonlyMap<string, ColumnOrigin | undefined>, colName: string): { readonly origin: ColumnOrigin; readonly key: string } | undefined => {
    const origin = origins.get(colName);
    if (!origin) return undefined;
    const cols = sources.get(sourceKey(origin.database, origin.table));
    const desc = cols && described.get(cols);
    if (!desc) return undefined;
    const descCol = desc.columns.find((c) => c.name === origin.column);
    if (!descCol || (descCol.dtype.kind !== "lowCardinality" && !descCol.typeText.startsWith("LowCardinality("))) return undefined;
    const inKey = descCol.keys.sorting || descCol.keys.primary || desc.sortingKey.includes(origin.column) || desc.primaryKey.includes(origin.column);
    if (!inKey) return undefined;
    return { origin, key: `${origin.database}\0${origin.table}\0${origin.column}` };
  };

  for (const node of order) {
    const kids = planChildren(node);
    const kidIds = kids.map((k) => nodeId.get(k)!);
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k !== "source" && k !== "left" && k !== "right" && k !== "inputs") own[k] = v;
    }
    const key = canonicalText([kidIds, own]);
    let id = intern.get(key);
    if (id === undefined) {
      id = intern.size;
      intern.set(key, id);
    }
    nodeId.set(node, id);

    const sc = new Set<string>();
    if (node.kind === "scan") {
      sc.add(`${node.database}.${node.table}`);
    } else {
      for (const k of kids) for (const s of scans.get(k)!) sc.add(s);
    }
    scans.set(node, sc);

    const nodeOrigins =
      node.kind === "scan" || node.kind === "view" || node.kind === "inline" || node.kind === "rawQuery"
        ? scanOrigins(node, sources)
        : stepOrigins(node, originsByNode.get(kids[0]!)!, (sub) => originsByNode.get(sub)!);
    originsByNode.set(node, nodeOrigins);

    const keepsFilterStage =
      node.kind === "filter" ||
      node.kind === "sort" ||
      node.kind === "annotate" ||
      node.kind === "expect" ||
      node.kind === "drop" ||
      node.kind === "rename" ||
      (node.kind === "project" && !node.exprs.some(([, e]) => exprHasWindowOrShift(e)));
    const lcMap = new Map<string, LcFilterState>();
    if (keepsFilterStage && kids.length === 1) {
      for (const [k, v] of lcStages.get(kids[0]!)!) lcMap.set(k, { ...v });
    }
    if (node.kind === "filter") {
      const atoms: Node[] = [];
      for (const rawPred of node.predicates) {
        const pred = keep(rawPred, omitted);
        if (!pred) continue;
        const todo: Node[] = [pred];
        while (todo.length) {
          const cur = todo.pop()!;
          if (cur.kind === "bin" && cur.op === "AND") todo.push(cur.rhs, cur.lhs);
          else atoms.push(cur);
        }
      }
      for (const atom of atoms) {
        if (flagged.size > 0 && mentions(atom, flagged).size > 0) continue;
        if (atom.kind !== "bin" || !/^(EQ|NEQ|LT|LTE|GT|GTE)$/.test(atom.op)) continue;
        const matched = new Map<string, ColumnOrigin>();
        for (const side of [atom.lhs, atom.rhs]) {
          if (side.kind !== "col" || side.side) continue;
          const hit = lcKeyOrigin(nodeOrigins, side.name);
          if (hit) matched.set(hit.key, hit.origin);
        }
        for (const [colKey, origin] of matched) {
          const st = lcMap.get(colKey) ?? { eq: 0, other: 0, reported: false };
          if (atom.op === "EQ") st.eq += 1;
          else st.other += 1;
          lcMap.set(colKey, st);
          if (!st.reported && st.eq >= 1 && st.eq + st.other >= 2) {
            st.reported = true;
            let alerts = lcAlerts.get(node);
            if (!alerts) lcAlerts.set(node, (alerts = []));
            alerts.push(origin);
          }
        }
      }
    }
    lcStages.set(node, lcMap);

    let rows: bigint | undefined;
    if (node.kind === "scan") {
      const cols = sources.get(sourceKey(node.database, node.table));
      const raw = cols && described.get(cols)?.rows;
      if (raw !== undefined && /^\d+$/.test(raw)) rows = BigInt(raw);
    } else if (node.kind === "limit") {
      const childRows = maxRows.get(node.source);
      const lim = BigInt(node.n);
      rows = childRows !== undefined && childRows < lim ? childRows : lim;
    } else if (node.kind === "aggregate" && node.keys.length === 0 && node.bucket === null) {
      rows = 1n;
    } else if (node.kind === "union") {
      let sum = 0n;
      let any = false;
      for (const k of kids) {
        const r = maxRows.get(k);
        if (r !== undefined) {
          sum += r;
          any = true;
        }
      }
      rows = any ? sum : undefined;
    } else {
      for (const k of kids) {
        const r = maxRows.get(k);
        if (r !== undefined && (rows === undefined || r > rows)) rows = r;
      }
    }
    maxRows.set(node, rows);
  }

  const skipSourceOf = new WeakSet<PlanNode>();
  for (const node of order) {
    const skip = withTotalsSkipParent(node, nodeId);
    if (skip) skipSourceOf.add(skip);
  }
  const countStack: PlanNode[] = [root];
  while (countStack.length) {
    const cur = countStack.pop()!;
    if (cur.kind !== "scan") {
      const id = nodeId.get(cur)!;
      idCount.set(id, (idCount.get(id) ?? 0) + 1);
    }
    if (!skipSourceOf.has(cur)) {
      for (const child of planChildren(cur)) countStack.push(child);
    }
  }

  // Track maximal repeated non-scan subplan IDs per subtree so join self-scan checks don't double-report a shared subplan.
  const repIn = new Map<PlanNode, ReadonlySet<number>>();
  for (const node of order) {
    const id = nodeId.get(node)!;
    if (node.kind !== "scan" && (idCount.get(id) ?? 0) >= 2) {
      repIn.set(node, new Set([id]));
    } else {
      const set = new Set<number>();
      for (const k of planChildren(node)) for (const r of repIn.get(k)!) set.add(r);
      repIn.set(node, set);
    }
  }

  const reportedRepeat = new Set<number>();
  const reportedEwm = new Set<number>();
  const reportedExact = new Set<number>();
  const subplanEntries: { readonly plan: PlanNode; readonly path: NodePath }[] = [];
  const top: (readonly [PlanNode, boolean, NodePath])[] = [[root, false, basePath]];
  while (top.length) {
    const [node, inRepeat, path] = top.pop()!;
    const id = nodeId.get(node)!;
    const repeated = node.kind !== "scan" && (idCount.get(id) ?? 0) >= 2;
    if (repeated && !inRepeat) {
      if (reportedRepeat.has(id)) continue;
      reportedRepeat.add(id);
      pushAdv(
        {
          code: "A-CTE-RESCAN",
          message: "A subplan is referenced more than once; ClickHouse executes each CTE reference separately without materialization (E9, §3.1).",
          suggestion: advisoryFixFor("A-CTE-RESCAN"),
        },
        basePath,
        node,
      );
    }
    const alerts = lcAlerts.get(node);
    if (alerts) {
      for (const origin of alerts) {
        pushAdv(
          {
            code: "A-LC-REDUNDANT-KEY",
            message: `Filter combines eq with another comparison on LowCardinality key column ${JSON.stringify(origin.column)} (${origin.database}.${origin.table}), which disables ClickHouse primary-key index pruning (§17).`,
            suggestion: advisoryFixFor("A-LC-REDUNDANT-KEY"),
          },
          path,
          node,
        );
      }
    }
    if (node.kind === "join" || node.kind === "asofJoin") {
      const lScans = scans.get(node.left)!;
      const rScans = scans.get(node.right)!;
      const shared = [...lScans].filter((s) => rScans.has(s)).sort();
      if (shared.length > 0) {
        const lRep = repIn.get(node.left)!;
        const rRep = repIn.get(node.right)!;
        let sharesSubplan = false;
        for (const r of lRep) if (rRep.has(r)) { sharesSubplan = true; break; }
        if (!sharesSubplan) {
          pushAdv(
            {
              code: "A-CTE-RESCAN",
              message: `Self-join reads ${listed(shared)} more than once; ClickHouse executes each branch separately without CTE materialization (E9, §3.1).`,
              suggestion: advisoryFixFor("A-CTE-RESCAN"),
            },
            path,
            node,
          );
        }
      }
    }
    if (!reportedEwm.has(id)) {
      const emitEwm = (unpartitioned: boolean, srcRows: bigint | undefined): boolean => {
        if (unpartitioned) {
          reportedEwm.add(id);
          pushAdv(
            {
              code: "A-EWM-LARGE",
              message: "Unpartitioned ewm() buffers and sorts every row of its input in memory (§17).",
              suggestion: advisoryFixFor("A-EWM-LARGE"),
            },
            path,
            node,
          );
          return true;
        }
        if (srcRows !== undefined && srcRows > EWM_LARGE_ROWS) {
          reportedEwm.add(id);
          pushAdv(
            {
              code: "A-EWM-LARGE",
              message: `ewm() over an input estimated at ${srcRows} rows buffers and sorts every row of each group in memory (§17).`,
              suggestion: advisoryFixFor("A-EWM-LARGE"),
            },
            path,
            node,
          );
          return true;
        }
        return false;
      };
      if (node.kind === "aggregate" && node.measures.some(([, expr]) => exprHasEwm(expr))) {
        emitEwm((node.keys.length === 0 && node.bucket === null) || node.modifier !== undefined, maxRows.get(node.source));
      } else {
        const exprs = stageWindowExprs(node, omitted);
        if (exprs?.length) {
          const srcRows = maxRows.get((node as { readonly source: PlanNode }).source);
          for (const expr of exprs) {
            if (visitWindows(expr, (win) => exprHasEwm(win.body) && emitEwm(win.scope.by.length === 0, srcRows))) break;
          }
        }
      }
    }
    if (!reportedExact.has(id)) {
      let srcRows: bigint | undefined;
      let kernel: "nunique" | "quantile" | "quantiles" | undefined;
      if (node.kind === "aggregate") {
        srcRows = maxRows.get(node.source);
        for (const [, expr] of node.measures) {
          kernel = exactLargeKernel(expr);
          if (kernel) break;
        }
      } else {
        const exprs = stageWindowExprs(node, omitted);
        if (exprs?.length) {
          srcRows = maxRows.get((node as { readonly source: PlanNode }).source);
          for (const expr of exprs) {
            visitWindows(expr, (win) => {
              kernel = exactLargeKernel(win.body);
              return kernel !== undefined;
            });
            if (kernel) break;
          }
        }
      }
      if (kernel && srcRows !== undefined && srcRows > EWM_LARGE_ROWS) {
        reportedExact.add(id);
        pushAdv(
          {
            code: "A-EXACT-LARGE",
            message: `Exact ${kernel}() over an input estimated at ${srcRows} rows keeps exact state in memory (§13).`,
            suggestion: advisoryFixFor("A-EXACT-LARGE"),
          },
          path,
          node,
        );
      }
    }
    exprSubplanEntries(node, path, subplanEntries);
    if (!skipSourceOf.has(node)) {
      const nextInRepeat = inRepeat || repeated;
      const kids = planChildSteps(node, path);
      for (let i = kids.length - 1; i >= 0; i--) top.push([kids[i]![0], nextInRepeat, kids[i]![1]]);
    }
  }

  const needsPass2Advice = order.some((node) => {
    if (node.kind === "view") return true;
    if (node.kind === "rawQuery") return classifyPlanSource(node) !== undefined;
    if (node.kind !== "scan") return false;
    const cols = sources.get(sourceKey(node.database, node.table));
    const desc = cols && described.get(cols);
    return Boolean(desc && (desc.sortingKey.length > 0 || desc.rows !== undefined || desc.isView || node.sample !== undefined));
  });
  if (needsPass2Advice) adviseScansAndJoins(root, sources, advice, omitted, flagged, seen, initialCapped, basePath, adviceOrigins);

  for (const entry of subplanEntries) {
    const spSig = `${branchPathOf(entry.path)?.join(".") ?? ""}\0${structIds?.get(entry.plan) ?? ""}`;
    if (!visitedSub.has(spSig)) {
      advisePlan(entry.plan, sources, advice, omitted, flagged, seen, visitedSub, false, entry.path, adviceOrigins, structIds);
    }
  }
}

function exprSubplans(node: PlanNode, out: PlanNode[]): void {
  const entries: { readonly plan: PlanNode; readonly path: NodePath }[] = [];
  exprSubplanEntries(node, [], entries);
  for (const e of entries) out.push(e.plan);
}

function exprSubplanEntries(node: PlanNode, basePath: NodePath, out: { readonly plan: PlanNode; readonly path: NodePath }[]): void {
  const roots: (readonly [unknown, NodePath])[] = [];
  switch (node.kind) {
    case "filter":
      for (let i = 0; i < node.predicates.length; i++) roots.push([node.predicates[i], [...basePath, "predicates", i]]);
      break;
    case "project":
      for (let i = 0; i < node.exprs.length; i++) roots.push([node.exprs[i]![1], [...basePath, "exprs", i, 1]]);
      break;
    case "aggregate":
      for (let i = 0; i < node.keys.length; i++) roots.push([node.keys[i]![1], [...basePath, "keys", i, 1]]);
      for (let i = 0; i < node.measures.length; i++) roots.push([node.measures[i]![1], [...basePath, "measures", i, 1]]);
      break;
    case "sort":
      for (let i = 0; i < node.keys.length; i++) roots.push([node.keys[i]!.expr, [...basePath, "keys", i, "expr"]]);
      break;
    case "latestBy":
      for (let i = 0; i < node.key.length; i++) roots.push([node.key[i], [...basePath, "key", i]]);
      for (let i = 0; i < node.orderBy.length; i++) roots.push([node.orderBy[i]!.expr, [...basePath, "orderBy", i, "expr"]]);
      break;
    case "join":
      for (let i = 0; i < node.where.length; i++) roots.push([node.where[i], [...basePath, "where", i]]);
      break;
    case "asofJoin":
      if (node.validate) roots.push([node.validate.valid, [...basePath, "validate", "valid"]]);
      if (Array.isArray(node.tieBreak)) {
        for (let i = 0; i < node.tieBreak.length; i++) roots.push([node.tieBreak[i]!.expr, [...basePath, "tieBreak", i, "expr"]]);
      }
      if (node.recordedAt && "cutoff" in node.recordedAt) roots.push([node.recordedAt.cutoff, [...basePath, "recordedAt", "cutoff"]]);
      break;
  }
  while (roots.length) {
    const [cur, curPath] = roots.pop()!;
    if (cur === null || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) roots.push([cur[i], [...curPath, i]]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj["kind"] === "subquery") {
      out.push({ plan: obj["plan"] as PlanNode, path: [...curPath, "plan"] });
      continue;
    }
    if (obj["kind"] === "inSubquery") {
      out.push({ plan: obj["plan"] as PlanNode, path: [...curPath, "plan"] });
      roots.push([obj["arg"], [...curPath, "arg"]]);
      continue;
    }
    const entries = Object.entries(obj);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [k, v] = entries[i]!;
      if (v !== null && typeof v === "object") roots.push([v, [...curPath, k]]);
    }
  }
}

const KEY_EXPAND_MAX = 64;
const NON_MONOTONIC_KEY_EXPR = /\b(?:sipHash(?:64|128|128Reference)(?:Keyed)?|cityHash64|xxHash(?:32|64)|xxh3|farmHash64|farmFingerprint64|wyHash64|metroHash64|intHash(?:32|64)|javaHash(?:UTF16(?:LE|BE))?|hiveHash|URLHash|(?:kostik|yandex|jump)ConsistentHash|murmurHash[23]_(?:32|64|128)|(?:gcc|kafka)MurmurHash|md[45]|halfMD5|sha(?:1|224|256|384|512(?:_256)?)|blake3|keccak256|crc32(?:ieee)?|crc64|modulo(?:OrZero|Legacy)?|positiveModulo)\s*\(/i;
const BUCKET_FLOOR_MOD = /^\(?\s*([A-Za-z_][A-Za-z0-9_]*)\s*-\s*\(\s*\1\s*%\s*\d+\s*\)\s*\)?$/;

function keyColOf(entry: string, known: ReadonlySet<string>): string | undefined {
  const cleaned = entry.trim().replace(/\s+(?:ASC|DESC)$/i, "").trim();
  const bare = bareKeyCol(cleaned, known);
  if (bare !== null) return bare;
  if (NON_MONOTONIC_KEY_EXPR.test(cleaned)) return undefined;
  if (cleaned.startsWith("-") || (cleaned.includes("%") && !BUCKET_FLOOR_MOD.test(cleaned))) return undefined;
  const refs = extractRefs(cleaned, known);
  return refs.length === 1 ? refs[0] : undefined;
}

function substituteCols(root: Node, mapping: ReadonlyMap<string, Node>): Node {
  if (!mapping.size) return root;
  if (!exprHasKind(root, (obj) => obj["kind"] === "col" && !obj["side"] && mapping.has(obj["name"] as string))) return root;
  let budget = KEY_EXPAND_MAX;
  const copy = (value: unknown): unknown => {
    if (value === null || typeof value !== "object" || budget <= 0) return value;
    if (Array.isArray(value)) return value.map(copy);
    const obj = value as Record<string, unknown>;
    if (obj["kind"] === "subquery") return value;
    if (obj["kind"] === "inSubquery") {
      budget--;
      return { ...obj, arg: copy(obj["arg"]) };
    }
    if (obj["kind"] === "col" && !obj["side"] && mapping.has(obj["name"] as string)) {
      budget--;
      return mapping.get(obj["name"] as string)!;
    }
    budget--;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = copy(v);
    return out;
  };
  return copy(root) as Node;
}

const exprHasAnyCol = (root: Node): boolean => exprHasKind(root, (obj) => obj["kind"] === "col");
const exprMentionsCol = (root: Node, col: string): boolean => exprHasKind(root, (obj) => obj["kind"] === "col" && !obj["side"] && obj["name"] === col);

/**
 * True when casting `from` -> `to` lowers to a ClickHouse primary-index-monotonic expression that preserves order
 * without narrowing or lossy rounding (verified via `EXPLAIN indexes = 1` on ClickHouse 26.11):
 * - Same base type (`x` / `toNullable(x)`).
 * - Lossless integer widening (same sign `to.bits >= from.bits`, or unsigned -> strictly wider signed; for nullable
 *   inputs only single-step `widen()` lowers to `toIntN(x)` without an `if(isNull(...))` guard).
 * - Float32 -> Float64 (`toFloat64(x)`).
 * - Lossless integer -> float (`<=32`-bit int -> `Float64`, `<=16`-bit int -> `Float32`).
 * - `Date` -> `Date32` and `DateTime`/`DateTime64` -> `Date32` (`toDate32(x)`).
 * - Same-precision `DateTime`/`DateTime64` timezone conversion (`toTimeZone(x, tz)`), and zoneless `DateTime` /
 *   `DateTime64` precision widening lowering to 2-arg `toDateTime64(x, p)` (3-arg `toDateTime64(x, p, tz)` does not
 *   prune granules in ClickHouse 26.11).
 */
function isMonotonicCast(from: RType, to: RType): boolean {
  if (from.kind === "any" || to.kind === "any") return false;
  const baseFrom = nullable(from, false);
  const baseTo = nullable(to, false);
  if (baseFrom.text === baseTo.text && baseFrom.text !== "") return true;
  if (baseFrom.kind === "int" && baseTo.kind === "int") {
    if (from.nullable && widenedType(from).text !== baseTo.text) return false;
    const fb = baseFrom.bits ?? 0;
    const tb = baseTo.bits ?? 0;
    if (baseFrom.signed === baseTo.signed) return tb >= fb;
    return baseFrom.signed === false && baseTo.signed === true && tb > fb;
  }
  if (baseFrom.kind === "float" && baseTo.kind === "float") {
    return (baseTo.bits ?? 0) >= (baseFrom.bits ?? 0);
  }
  if (baseFrom.kind === "int" && baseTo.kind === "float") {
    const fb = baseFrom.bits ?? 64;
    return baseTo.bits === 64 ? fb <= 32 : baseTo.bits === 32 && fb <= 16;
  }
  if (baseFrom.kind === "date" && baseTo.kind === "date") {
    return baseFrom.text === "Date" && baseTo.text === "Date32";
  }
  if (baseFrom.kind === "time" && baseTo.text === "Date32") {
    return true;
  }
  if (baseFrom.kind === "time" && baseTo.kind === "time") {
    const fp = baseFrom.precision ?? 0;
    const tp = baseTo.precision ?? 0;
    const from64 = baseFrom.text.startsWith("DateTime64");
    const to64 = baseTo.text.startsWith("DateTime64");
    const toTz = zoneOf(baseTo);
    if (from64 === to64 && fp === tp && toTz !== undefined) return true;
    if (to64 && toTz === undefined && tp >= fp && (tp < 9 || !from64 || fp === 9)) return true;
    return false;
  }
  return false;
}

/** True when `expr` is `col` itself or a ClickHouse primary-index-monotonic wrapper of `col` (`dt.year`, `dt.floor`, lossless widening casts, etc.). */
function isMonotonicKey(expr: Node, col: string, colRt?: RType, types?: WeakMap<Node, RType | null>): boolean {
  const chain: Node[] = [];
  let cur: Node = expr;
  while (true) {
    if (
      cur.kind === "builtin" &&
      builtinKeyEffect(cur.name) === "monotonic" &&
      cur.args.length >= 1 &&
      cur.args.slice(1).every((a) => !exprHasAnyCol(a))
    ) {
      chain.push(cur);
      cur = cur.args[0]!;
      continue;
    }
    if (cur.kind === "cast") {
      chain.push(cur);
      cur = cur.arg;
      continue;
    }
    break;
  }
  if (cur.kind !== "col" || cur.side || cur.name !== col) return false;
  let curRt: RType | undefined = colRt ?? types?.get(cur) ?? undefined;
  for (let i = chain.length - 1; i >= 0; i--) {
    const step = chain[i]!;
    if (step.kind === "cast") {
      const fromRt = curRt ?? types?.get(step.arg) ?? undefined;
      const toRt = nodeType.get(step) ?? types?.get(step) ?? typeOf(step.to);
      if (!fromRt || !isMonotonicCast(fromRt, toRt)) return false;
      curRt = nullable(toRt, fromRt.nullable || toRt.nullable);
    } else if (step.kind === "builtin") {
      const known = types?.get(step);
      if (known) {
        curRt = known;
      } else if (step.name === "dt.year") {
        curRt = curRt ? nullable(t.UInt16.rt, curRt.nullable) : t.UInt16.rt;
      } else if (step.name === "dt.floorDate" || step.name === "startOfQuarter") {
        curRt = curRt ? nullable(t.Date32.rt, curRt.nullable) : t.Date32.rt;
      } else if (step.name === "dt.floor") {
        const every = step.options["every"] as Duration | undefined;
        const tz = step.options["tz"] as string | undefined;
        if (curRt && every) curRt = bucketRt(curRt, every, tz, true);
      }
    }
  }
  return true;
}

/** True when `expr` references `col` inside a non-monotonic / key-defeating expression. */
function isWrappedKey(expr: Node, col: string, colRt?: RType, types?: WeakMap<Node, RType | null>): boolean {
  return !isMonotonicKey(expr, col, colRt, types) && exprMentionsCol(expr, col);
}

const isNonNullConst = (n: Node): boolean => !exprHasAnyCol(n) && !(n.kind === "lit" && n.value === null);

/** True when scan-level predicate `atom` allows ClickHouse MergeTree primary-index pruning on `col`. */
function prunesKey(atom: Node, col: string, colRt?: RType, types?: WeakMap<Node, RType | null>): boolean {
  if (atom.kind === "bin") {
    if (atom.op === "AND") return prunesKey(atom.lhs, col, colRt, types) || prunesKey(atom.rhs, col, colRt, types);
    if (atom.op === "OR") return prunesKey(atom.lhs, col, colRt, types) && prunesKey(atom.rhs, col, colRt, types);
    if (/^(EQ|LT|LTE|GT|GTE)$/.test(atom.op)) {
      return (isMonotonicKey(atom.lhs, col, colRt, types) && !exprHasAnyCol(atom.rhs)) || (isMonotonicKey(atom.rhs, col, colRt, types) && !exprHasAnyCol(atom.lhs));
    }
    if (atom.op === "EQ_NULL_SAFE") {
      return (isMonotonicKey(atom.lhs, col, colRt, types) && isNonNullConst(atom.rhs)) || (isMonotonicKey(atom.rhs, col, colRt, types) && isNonNullConst(atom.lhs));
    }
    return false;
  }
  if (atom.kind === "unary" && atom.op === "IS_NULL") {
    return isMonotonicKey(atom.arg, col, colRt, types);
  }
  if (atom.kind === "in") {
    return isMonotonicKey(atom.arg, col, colRt, types) && atom.values.every((v) => !exprHasAnyCol(v));
  }
  if (atom.kind === "inSubquery") {
    return isMonotonicKey(atom.arg, col, colRt, types);
  }
  if (atom.kind === "builtin" && builtinKeyEffect(atom.name) === "prefix" && atom.args.length === 2) {
    return isMonotonicKey(atom.args[0]!, col, colRt, types) && !exprHasAnyCol(atom.args[1]!);
  }
  return false;
}

/** True when scan-level predicate `atom` can use a data-skipping index of `indexType` on `col` (§4.1, §13). */
function skipIndexPrunes(atom: Node, indexType: string, col: string, bareOnly: boolean, colRt?: RType, types?: WeakMap<Node, RType | null>): boolean {
  const base = /^([A-Za-z0-9_]+)/.exec(indexType.trim())?.[1]?.toLowerCase() ?? "";
  if (base === "minmax" || base === "set") return prunesKey(atom, col, colRt, types);
  const isBloom = base === "bloom_filter";
  const isStringBf = base === "ngrambf_v1" || base === "tokenbf_v1";
  if (!isBloom && !isStringBf) return false;
  const isTarget = (expr: Node): boolean => {
    let cur: Node = expr;
    while (
      !bareOnly &&
      cur.kind === "builtin" &&
      (cur.name === "str.lower" || cur.name === "str.upper" || builtinKeyEffect(cur.name) === "monotonic") &&
      cur.args.length >= 1 &&
      cur.args.slice(1).every((a) => !exprHasAnyCol(a))
    ) {
      cur = cur.args[0]!;
    }
    return cur.kind === "col" && !cur.side && cur.name === col;
  };
  const check = (n: Node): boolean => {
    if (n.kind === "bin") {
      if (n.op === "AND") return check(n.lhs) || check(n.rhs);
      if (n.op === "OR") return check(n.lhs) && check(n.rhs);
      if (n.op === "EQ") return (isTarget(n.lhs) && !exprHasAnyCol(n.rhs)) || (isTarget(n.rhs) && !exprHasAnyCol(n.lhs));
      if (n.op === "EQ_NULL_SAFE") return (isTarget(n.lhs) && isNonNullConst(n.rhs)) || (isTarget(n.rhs) && isNonNullConst(n.lhs));
      return false;
    }
    if (n.kind === "in") return isTarget(n.arg) && n.values.every((v) => !exprHasAnyCol(v));
    if (n.kind === "inSubquery") return isTarget(n.arg);
    if (isStringBf && n.kind === "builtin" && (n.name === "str.contains" || n.name === "str.startsWith" || n.name === "str.endsWith" || n.name === "str.like") && n.args.length === 2) {
      return isTarget(n.args[0]!) && !exprHasAnyCol(n.args[1]!);
    }
    return false;
  };
  return check(atom);
}

/** True when scan-level predicate `atom` compares or tests `col` wrapped in a non-monotonic expression (`A-KEY-WRAPPED`). */
function wrapsKey(atom: Node, col: string, colRt?: RType, types?: WeakMap<Node, RType | null>): boolean {
  if (atom.kind === "bin") {
    if (atom.op === "AND" || atom.op === "OR") return wrapsKey(atom.lhs, col, colRt, types) || wrapsKey(atom.rhs, col, colRt, types);
    if (/^(EQ|EQ_NULL_SAFE|NEQ|LT|LTE|GT|GTE)$/.test(atom.op)) return isWrappedKey(atom.lhs, col, colRt, types) || isWrappedKey(atom.rhs, col, colRt, types);
    return false;
  }
  if (atom.kind === "in" || atom.kind === "inSubquery") return isWrappedKey(atom.arg, col, colRt, types);
  if (atom.kind === "unary" && atom.op === "NOT") return wrapsKey(atom.arg, col, colRt, types);
  if (atom.kind === "builtin" && atom.args.length >= 1) {
    const effect = builtinKeyEffect(atom.name);
    if (effect === "wrapped") return exprMentionsCol(atom.args[0]!, col);
    if (effect === "prefix") return isWrappedKey(atom.args[0]!, col, colRt, types);
  }
  if (atom.kind === "call" || atom.kind === "raw") return exprMentionsCol(atom, col);
  return false;
}

function exprCols(root: unknown, out: Set<string>, side?: "left" | "right"): void {
  const stack: unknown[] = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj["kind"] === "subquery") continue;
    if (obj["kind"] === "inSubquery") {
      stack.push(obj["arg"]);
      continue;
    }
    if (obj["kind"] === "col" && (side ? obj["side"] === side : !obj["side"])) {
      out.add(obj["name"] as string);
      continue;
    }
    for (const v of Object.values(obj)) if (v !== null && typeof v === "object") stack.push(v);
  }
}

function isWideStringCol(col: TableInfo["columns"][number]): boolean {
  if (col.dtype.kind === "lowCardinality" || col.typeText.startsWith("LowCardinality(")) return false;
  const inner = col.dtype.kind === "nullable" ? col.dtype.inner : col.dtype;
  return inner.kind === "string" && inner.fixed === undefined && !/^(?:Nullable\()?FixedString\(/.test(col.typeText);
}

function activePredicates(
  preds: readonly Node[],
  omitted: ReadonlySet<string>,
  flagged: ReadonlySet<string>,
): Node[] {
  const out: Node[] = [];
  for (const rawPred of preds) {
    const pred = keep(rawPred, omitted);
    if (!pred) continue;
    const todo: Node[] = [pred];
    while (todo.length) {
      const cur = todo.pop()!;
      if (cur.kind === "bin" && cur.op === "AND") todo.push(cur.rhs, cur.lhs);
      else if (flagged.size === 0 || mentions(cur, flagged).size === 0) out.push(cur);
    }
  }
  return out;
}

function asofCutoffFilter(
  node: Extract<PlanNode, { kind: "asofJoin" }>,
  omitted: ReadonlySet<string>,
  flagged: ReadonlySet<string>,
): readonly Node[] {
  if (!node.recordedAt || !("cutoff" in node.recordedAt)) return [];
  const pred: Node = {
    kind: "bin",
    op: node.recordedAt.allowExact ? "LTE" : "LT",
    lhs: { kind: "col", name: node.recordedAt.right },
    rhs: node.recordedAt.cutoff,
  };
  return activePredicates([pred], omitted, flagged);
}

function rightUnfilteredScan(
  root: PlanNode,
  sources: ReadonlyMap<string, readonly Col[]>,
  omitted: ReadonlySet<string>,
  flagged: ReadonlySet<string>,
): TableInfo | undefined {
  const visitedUncapped = new WeakSet<PlanNode>();
  const todo: (readonly [PlanNode, bigint | undefined])[] = [[root, undefined]];
  while (todo.length) {
    const [node, limitCap] = todo.pop()!;
    if (limitCap === undefined) {
      if (visitedUncapped.has(node)) continue;
      visitedUncapped.add(node);
    }
    if (node.kind === "filter") {
      if (activePredicates(node.predicates, omitted, flagged).length > 0) continue;
      todo.push([node.source, limitCap]);
      continue;
    }
    if (node.kind === "limit") {
      const lim = BigInt(node.n);
      const nextCap = limitCap !== undefined && limitCap < lim ? limitCap : lim;
      if (nextCap <= GRANULE_ROWS) continue;
      todo.push([node.source, nextCap]);
      continue;
    }
    if (node.kind === "aggregate") {
      if (node.keys.length === 0 && node.bucket === null) continue;
      todo.push([node.source, limitCap]);
      continue;
    }
    if (node.kind === "scan") {
      const cols = sources.get(sourceKey(node.database, node.table));
      const desc = cols && described.get(cols);
      if (desc?.rows !== undefined && /^\d+$/.test(desc.rows)) {
        const raw = BigInt(desc.rows);
        const eff = limitCap !== undefined && limitCap < raw ? limitCap : raw;
        if (eff > GRANULE_ROWS) return desc;
      }
      continue;
    }
    if (node.kind === "join") {
      todo.push([node.right, limitCap], [node.left, limitCap]);
      continue;
    }
    if (node.kind === "asofJoin") {
      if (asofCutoffFilter(node, omitted, flagged).length === 0) todo.push([node.right, limitCap]);
      todo.push([node.left, limitCap]);
      continue;
    }
    if (node.kind === "union") {
      for (let i = node.inputs.length - 1; i >= 0; i--) todo.push([node.inputs[i]!, limitCap]);
      continue;
    }
    if ("source" in node) todo.push([node.source, limitCap]);
  }
  return undefined;
}

const FEDERATED_DB_KINDS = new Set(["postgres", "mysql", "sqlite"]);
const LAKE_KINDS = new Set(["iceberg", "icebergS3", "deltaLake"]);
const REMOTE_SOURCE_KINDS = new Set(["postgres", "mysql", "sqlite", "s3", "r2", "url", "iceberg", "icebergS3", "deltaLake"]);
const RAW_FN_RE = /\bFROM\s+(postgresql|postgres|mysql|sqlite|s3|url|icebergS3|iceberg|deltaLake)\s*\(/i;
const HIVE_PATH_RE = /\/[A-Za-z_][A-Za-z0-9_]*=(?:\*|\{[^}]+\}|[^/?#'"]+)/;
const NON_PUSHDOWN_BIN_OPS = new Set(["ADD", "SUB", "MUL", "DIV", "FLOORDIV", "MOD", "ILIKE", "MATCH"]);

function classifyPlanSource(node: PlanNode): SourceMeta | undefined {
  const attached = sourceMetaOf(node);
  if (attached) return attached;
  if (node.kind !== "rawQuery") return undefined;
  const sqlText = node.parts.filter((p): p is string => typeof p === "string").join("");
  const m = RAW_FN_RE.exec(sqlText);
  if (!m) return undefined;
  const rawKind = m[1]!.toLowerCase();
  const kind = rawKind === "postgresql" ? "postgres" : rawKind === "icebergs3" ? "icebergS3" : rawKind === "deltalake" ? "deltaLake" : rawKind;
  return {
    kind,
    hivePartitioned: HIVE_PATH_RE.test(sqlText),
    useHivePartitioning: /\buse_hive_partitioning\s*=\s*1\b/i.test(sqlText),
    ...(kind === "icebergS3" && /\buse_iceberg_partition_pruning\s*=\s*0\b/i.test(sqlText) ? { useIcebergPruning: false } : {}),
  };
}

function collectSourceKinds(root: PlanNode): Set<string> {
  const kinds = new Set<string>();
  const todo: PlanNode[] = [root];
  const seen = new WeakSet<PlanNode>();
  while (todo.length) {
    const cur = todo.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (cur.kind === "scan" || cur.kind === "view") {
      kinds.add("local");
    } else if (cur.kind === "rawQuery") {
      const meta = classifyPlanSource(cur);
      if (meta) kinds.add(meta.kind);
    } else if (cur.kind !== "inline") {
      for (const child of planChildren(cur)) todo.push(child);
    }
  }
  return kinds;
}

function isPreAggregated(root: PlanNode): boolean {
  let cur: PlanNode = root;
  for (;;) {
    if (cur.kind === "aggregate" || cur.kind === "distinct") return true;
    if (cur.kind === "filter" || cur.kind === "project" || cur.kind === "drop" || cur.kind === "rename" || cur.kind === "sort" || cur.kind === "limit" || cur.kind === "annotate" || cur.kind === "expect") {
      cur = cur.source;
      continue;
    }
    return false;
  }
}

function exprHasCol(node: Node): boolean {
  if (node.kind === "col") return true;
  if (node.kind === "bin") return exprHasCol(node.lhs) || exprHasCol(node.rhs);
  if (node.kind === "unary") return exprHasCol(node.arg);
  if (node.kind === "cast") return exprHasCol(node.arg);
  if (node.kind === "call" || node.kind === "builtin" || node.kind === "geo") return node.args.some(exprHasCol);
  return false;
}

function hasNonPushdownExpr(node: Node): boolean {
  switch (node.kind) {
    case "raw":
    case "call":
    case "builtin":
    case "dictGet":
    case "geo":
    case "at":
    case "inSubquery":
    case "subquery":
    case "lambda":
    case "case":
    case "cast":
      return true;
    case "bin":
      if (NON_PUSHDOWN_BIN_OPS.has(node.op) && (exprHasCol(node.lhs) || exprHasCol(node.rhs))) return true;
      return hasNonPushdownExpr(node.lhs) || hasNonPushdownExpr(node.rhs);
    case "unary":
      return hasNonPushdownExpr(node.arg);
    case "in":
      return hasNonPushdownExpr(node.arg);
    default:
      return false;
  }
}

/** Check MergeTree sorting-key pruning (`A-KEY-FILTER`, `A-KEY-WRAPPED`), `FINAL` (`A-FINAL-LARGE`), unbounded wide string scans (`A-WIDE-STRING`), unfiltered right join inputs (`A-RIGHT-UNFILTERED`), and federated/Hive/Iceberg advisories (§13, #395, ADR 0246). */
function adviseScansAndJoins(
  root: PlanNode,
  sources: ReadonlyMap<string, readonly Col[]>,
  advice: Advisory[],
  omitted: ReadonlySet<string>,
  flagged: ReadonlySet<string>,
  seen: Seen,
  initialCapped = false,
  basePath: NodePath = [],
  adviceOrigins?: WeakMap<Advisory, string>,
): void {
  const { frames, types } = seen;
  const rewritten = rewrite(root, RULES, {
    names: (node) => frames.get(node)?.map((c) => c.name) ?? [],
    colKind: (node, name) => frames.get(node)?.find((c) => c.name === name)?.rt.kind,
    failable: (predicate) => failable(predicate, (part) => types.get(part)),
  });

  // Compute column origins bottom-up on `rewritten.root` so top-down needed/usage sets stay exact through joins/renames.
  const rewIds = computeStructuralIds(rewritten.root);
  const rewOrder: PlanNode[] = [];
  const walkOrder: PlanNode[] = [rewritten.root];
  const queued = new WeakSet<PlanNode>([rewritten.root]);
  while (walkOrder.length) {
    const cur = walkOrder.pop()!;
    rewOrder.push(cur);
    for (const child of planChildren(cur)) {
      if (!queued.has(child)) {
        queued.add(child);
        walkOrder.push(child);
      }
    }
  }
  rewOrder.reverse();
  const originsRew = new WeakMap<PlanNode, ReadonlyMap<string, ColumnOrigin | undefined>>();
  for (const node of rewOrder) {
    if (node.kind === "scan" || node.kind === "view" || node.kind === "rawQuery") {
      originsRew.set(node, scanOrigins(node, sources));
    } else if (node.kind === "inline") {
      originsRew.set(node, new Map(node.columns.map(([n]) => [n, undefined])));
    } else {
      const kids = planChildren(node);
      const map = stepOrigins(node, originsRew.get(kids[0]!)!, (sub) => originsRew.get(sub)!);
      if (node.kind === "aggregate" && node.bucket && node.bucket.on.kind === "col" && !map.has(node.bucket.on.name)) {
        map.set(node.bucket.on.name, undefined);
      }
      originsRew.set(node, map);
    }
  }

  const rootCols = new Set(originsRew.get(rewritten.root)!.keys());
  type WalkState = {
    readonly node: PlanNode;
    readonly path: NodePath;
    readonly branchId: string;
    readonly filters: readonly Node[];
    readonly capped: boolean;
    readonly needed: ReadonlySet<string>;
    readonly filterSort: ReadonlySet<string>;
    readonly nonGroup: ReadonlySet<string>;
  };
  const reported = new Set<string>();
  const visitedNoFilter = new Map<string, Set<string>>();
  const rootBranchId = rewIds.get(rewritten.root) ?? "";
  const stack: WalkState[] = [
    { node: rewritten.root, path: basePath, branchId: rootBranchId, filters: [], capped: initialCapped, needed: rootCols, filterSort: new Set(), nonGroup: new Set(rootCols) },
  ];

  const sigOf = (s: WalkState): string =>
    `${s.branchId}|${s.capped ? 1 : 0}|${[...s.needed].sort().join("\0")}|${[...s.filterSort].sort().join("\0")}|${[...s.nonGroup].sort().join("\0")}`;

  const pushAdv = (adv: Omit<Advisory, "path">, path: NodePath, originKey: string): void => {
    const bp = branchPathOf(path);
    const frozen: Advisory = Object.freeze(bp ? { ...adv, path: bp } : { ...adv });
    if (adviceOrigins) adviceOrigins.set(frozen, originKey);
    advice.push(frozen);
  };

  const lookupCatalogCols = (database: string, table: string): readonly Col[] | undefined => {
    const k = sourceKey(database, table);
    const direct = sources.get(k);
    if (direct) return direct;
    for (const cols of sources.values()) {
      const found = catalogSources.get(cols)?.get(k);
      if (found) return found;
    }
    return undefined;
  };
  let catalogTablesCache: TableInfo[] | undefined;
  const catalogTables = (): readonly TableInfo[] => {
    if (catalogTablesCache) return catalogTablesCache;
    const byName = new Map<string, TableInfo>();
    const add = (cols: readonly Col[]): void => {
      const info = described.get(cols);
      if (info) byName.set(`${info.database}\0${info.table}`, info);
    };
    for (const cols of sources.values()) {
      add(cols);
      const sibling = catalogSources.get(cols);
      if (sibling) for (const sCols of sibling.values()) add(sCols);
    }
    catalogTablesCache = [...byName.values()];
    return catalogTablesCache;
  };
  const emitViewScan = (viewDb: string, viewTable: string, desc: TableInfo | undefined, isParamView: boolean, advPath: NodePath, originKey: string): void => {
    const dedup = `${branchPathOf(advPath)?.join(".") ?? ""}\0${viewDb}\0${viewTable}\0VIEW`;
    if (reported.has(dedup)) return;
    reported.add(dedup);
    const upstreamViews: string[] = [];
    const baseSources: string[] = [];
    const visited = new Set<string>([`${viewDb}\0${viewTable}`]);
    const baseSeen = new Set<string>();
    const queue = [...(desc?.viewMeta?.sources ?? [])];
    while (queue.length) {
      const src = queue.shift()!;
      const sk = `${src.database}\0${src.table}`;
      if (visited.has(sk)) continue;
      visited.add(sk);
      const sCols = lookupCatalogCols(src.database, src.table);
      const sDesc = sCols && described.get(sCols);
      if (sDesc?.isView) {
        upstreamViews.push(`${src.database}.${src.table}`);
        if (sDesc.viewMeta?.sources) queue.push(...sDesc.viewMeta.sources);
      } else {
        const fq = `${src.database}.${src.table}`;
        if (!baseSeen.has(fq)) {
          baseSeen.add(fq);
          baseSources.push(fq);
        }
      }
    }
    const candidates: { readonly score: number; readonly target: string; readonly note: string }[] = [];
    const directSrcKeys = new Set((desc?.viewMeta?.sources ?? []).map((s) => `${s.database}\0${s.table}`));
    const scoreSources = (candSources: readonly { readonly database: string; readonly table: string }[] | undefined): number => {
      if (!candSources?.length) return 0;
      if (candSources.some((s) => s.database === viewDb && s.table === viewTable)) return 3;
      if (directSrcKeys.size > 0 && [...directSrcKeys].every((k) => candSources.some((cs) => `${cs.database}\0${cs.table}` === k))) return 2;
      if (candSources.some((cs) => visited.has(`${cs.database}\0${cs.table}`))) return 1;
      return 0;
    };
    const seenTargets = new Set<string>();
    for (const cand of catalogTables()) {
      if (!cand.isView && cand.rmvSourceView) {
        const score = scoreSources(cand.rmvSourceView.sources);
        if (score > 0) {
          const target = `${cand.database}.${cand.table}`;
          if (!seenTargets.has(target)) {
            seenTargets.add(target);
            const rmv = cand.rmvSourceView;
            candidates.push({
              score,
              target,
              note: `populated by RMV ${rmv.database}.${rmv.view}${rmv.cadence ? `, ${rmv.cadence}` : ""}`,
            });
          }
        }
      } else if (cand.isView && (cand.viewKind === "materialized" || cand.viewKind === "refreshable") && cand.viewMeta?.target) {
        const score = scoreSources(cand.viewMeta.sources);
        if (score > 0) {
          const tgt = cand.viewMeta.target;
          const target = `${tgt.database}.${tgt.table}`;
          const tgtCols = lookupCatalogCols(tgt.database, tgt.table);
          const tgtDesc = tgtCols && described.get(tgtCols);
          if ((!tgtDesc || !tgtDesc.isView) && !seenTargets.has(target)) {
            seenTargets.add(target);
            candidates.push({
              score,
              target,
              note: `populated by ${cand.viewKind === "refreshable" ? "RMV" : "MV"} ${cand.database}.${cand.table}`,
            });
          }
        }
      }
    }
    candidates.sort((a, b) => (b.score - a.score) || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
    const message = upstreamViews.length > 0
      ? `Stacked view ${viewDb}.${viewTable} reads from upstream view(s) ${listed(upstreamViews.slice(0, 4))}, risking ClickHouse Code: 572 errors and full upstream scans (§13).`
      : `${isParamView ? "Parameterized view" : "View"} ${viewDb}.${viewTable} executes its defining query on every scan without a primary key (§13).`;
    const suggestion = candidates.length > 0
      ? `Query materialized target table ${candidates.slice(0, 2).map((c) => `${c.target} (${c.note})`).join(" or ")} instead, or query the underlying MergeTree table directly.`
      : baseSources.length > 0
        ? `Query underlying source table(s) ${listed(baseSources.slice(0, 4))} directly with sorting-key filters, or materialize this view via a Refreshable Materialized View.`
        : advisoryFixFor("A-VIEW-SCAN");
    pushAdv({ code: "A-VIEW-SCAN", message, suggestion }, advPath, originKey);
  };

  while (stack.length) {
    const st = stack.pop()!;
    const { node, path, branchId, filters, capped, needed, filterSort, nonGroup } = st;
    const nodeStructId = rewIds.get(node) ?? "";
    const originKey = `${branchId}\0${nodeStructId}`;
    const bpKey = branchPathOf(path)?.join(".") ?? "";
    if (filters.length === 0) {
      let seenSet = visitedNoFilter.get(nodeStructId);
      if (!seenSet) visitedNoFilter.set(nodeStructId, (seenSet = new Set()));
      const sig = sigOf(st);
      if (seenSet.has(sig)) continue;
      seenSet.add(sig);
    }
    if (node.kind === "view") {
      const cols = lookupCatalogCols(node.database, node.name);
      const desc: TableInfo | undefined = cols && described.get(cols);
      if (!desc || desc.viewKind === "view" || (desc.isView && desc.viewKind === undefined)) {
        emitViewScan(node.database, node.name, desc, true, path, originKey);
      }
      continue;
    }
    if (node.kind === "rawQuery") {
      const src = classifyPlanSource(node);
      if (src) {
        if (FEDERATED_DB_KINDS.has(src.kind) && filters.some(hasNonPushdownExpr)) {
          const dedup = `${bpKey}\0${src.kind}\0RP`;
          if (!reported.has(dedup)) {
            reported.add(dedup);
            pushAdv(
              {
                code: "A-REMOTE-PUSHDOWN",
                message: `Filter over federated ${src.kind} source contains a ClickHouse-specific expression or function that may not push down to the remote database (§13).`,
                suggestion: advisoryFixFor("A-REMOTE-PUSHDOWN"),
              },
              path,
              originKey,
            );
          }
        }
        if (
          (src.kind === "s3" || src.kind === "r2" || src.kind === "url") &&
          src.hivePartitioned &&
          (!src.useHivePartitioning || filters.length === 0)
        ) {
          const dedup = `${bpKey}\0${src.kind}\0HP`;
          if (!reported.has(dedup)) {
            reported.add(dedup);
            pushAdv(
              {
                code: "A-HIVE-PRUNING-MISSED",
                message: !src.useHivePartitioning
                  ? `Hive-partitioned ${src.kind} source is scanned without \`use_hive_partitioning = 1\`, preventing partition pruning (§13).`
                  : `Hive-partitioned ${src.kind} source is scanned without a filter predicate on a partition column (§13).`,
                suggestion: advisoryFixFor("A-HIVE-PRUNING-MISSED"),
              },
              path,
              originKey,
            );
          }
        } else if (LAKE_KINDS.has(src.kind) && !capped && (src.useIcebergPruning === false || filters.length === 0)) {
          const dedup = `${bpKey}\0${src.kind}\0LP`;
          if (!reported.has(dedup)) {
            reported.add(dedup);
            pushAdv(
              {
                code: "A-HIVE-PRUNING-MISSED",
                message: src.useIcebergPruning === false
                  ? `${src.kind} source disables partition pruning (\`use_iceberg_partition_pruning = 0\`) (§13).`
                  : `${src.kind} table is scanned without a filter predicate for partition/metadata pruning (§13).`,
                suggestion: advisoryFixFor("A-HIVE-PRUNING-MISSED"),
              },
              path,
              originKey,
            );
          }
        }
      }
      continue;
    }
    if (node.kind === "scan") {
      const cols = sources.get(sourceKey(node.database, node.table));
      const desc: TableInfo | undefined = cols && described.get(cols);
      if (!desc) continue;
      if (desc.isView) {
        if (desc.viewKind === "view" || desc.viewKind === undefined) {
          emitViewScan(desc.database, desc.table, desc, desc.engine === "ParameterizedView", path, originKey);
        }
        continue;
      }
      const hasRows = desc.rows !== undefined && /^\d+$/.test(desc.rows);
      const rowCount = hasRows ? BigInt(desc.rows!) : undefined;
      if (node.final && rowCount !== undefined && rowCount > EWM_LARGE_ROWS) {
        const dedup = `${bpKey}\0${desc.database}\0${desc.table}\0FINAL`;
        if (!reported.has(dedup)) {
          reported.add(dedup);
          pushAdv(
            {
              code: "A-FINAL-LARGE",
              message: `Scan of ${desc.database}.${desc.table} (~${desc.rows} rows) uses FINAL, which merges parts at query time (§13).`,
              suggestion: advisoryFixFor("A-FINAL-LARGE"),
            },
            path,
            originKey,
          );
        }
      }
      if (node.sample && !desc.samplingKey) {
        const dedup = `${bpKey}\0${desc.database}\0${desc.table}\0SAMPLE`;
        if (!reported.has(dedup)) {
          reported.add(dedup);
          pushAdv(
            {
              code: "A-SAMPLE-NO-KEY",
              message: `Scan of ${desc.database}.${desc.table} uses sample(), but the catalog snapshot records no SAMPLE BY key on this table (§13).`,
              suggestion: advisoryFixFor("A-SAMPLE-NO-KEY"),
            },
            path,
            originKey,
          );
        }
      }
      const known = new Set(desc.columns.map((c) => c.name));
      const leadCol = desc.sortingKey.length ? keyColOf(desc.sortingKey[0]!, known) : undefined;
      const keyCols: string[] = [];
      for (const entry of desc.sortingKey) {
        const col = keyColOf(entry, known);
        if (col && !keyCols.includes(col)) keyCols.push(col);
      }
      const colRtOf = (name: string): RType | undefined => cols?.find((c) => c.name === name)?.rt;
      const pruned = new Set<string>();
      const wrapped = new Set<string>();
      const servedByProjection =
        filters.length > 0 &&
        (desc.projections ?? []).some((p) => {
          if (p.groupBy?.length || !p.orderBy.length) return false;
          const projLead = keyColOf(p.orderBy[0]!, known);
          return projLead !== undefined && filters.some((atom) => prunesKey(atom, projLead, colRtOf(projLead), types));
        });
      if (keyCols.length) {
        for (const atom of filters) {
          for (const col of keyCols) {
            const rt = colRtOf(col);
            if (prunesKey(atom, col, rt, types)) pruned.add(col);
            else if (wrapsKey(atom, col, rt, types)) wrapped.add(col);
          }
        }
        const isTiny = rowCount !== undefined && rowCount <= GRANULE_ROWS;
        for (const col of keyCols) {
          if (wrapped.has(col) && !pruned.has(col)) {
            const dedup = `${bpKey}\0${desc.database}\0${desc.table}\0W\0${col}`;
            if (!reported.has(dedup)) {
              reported.add(dedup);
              pushAdv(
                {
                  code: "A-KEY-WRAPPED",
                  message: `Filter wraps sorting-key column ${JSON.stringify(col)} (${desc.database}.${desc.table}) in a non-monotonic expression, preventing primary-key granule pruning (§13).`,
                  suggestion: advisoryFixFor("A-KEY-WRAPPED"),
                },
                path,
                originKey,
              );
            }
          }
        }
        if (leadCol && !isTiny && !capped && !pruned.has(leadCol) && !wrapped.has(leadCol) && !servedByProjection) {
          const servedBySkipIndex =
            filters.length > 0 &&
            (desc.skipIndexes ?? []).some((idx) => {
              const idxCol = keyColOf(idx.expression, known);
              if (!idxCol) return false;
              const bare = bareKeyCol(idx.expression.trim(), known) !== null;
              return filters.some((atom) => skipIndexPrunes(atom, idx.type, idxCol, bare, colRtOf(idxCol), types));
            });
          if (!servedBySkipIndex) {
            const dedup = `${bpKey}\0${desc.database}\0${desc.table}\0F\0${leadCol}`;
            if (!reported.has(dedup)) {
              reported.add(dedup);
              pushAdv(
                {
                  code: "A-KEY-FILTER",
                  message: `Scan of ${desc.database}.${desc.table} does not filter on leading sorting-key column ${JSON.stringify(leadCol)} (ORDER BY ${desc.sortingKey.join(", ")}), preventing primary-key granule pruning (§13).`,
                  suggestion: advisoryFixFor("A-KEY-FILTER"),
                },
                path,
                originKey,
              );
            }
          }
        }
      }
      const hasSortingKey = keyCols.length > 0 && Boolean(leadCol);
      const keyPruned = (hasSortingKey && pruned.has(leadCol!)) || servedByProjection;
      if (rowCount !== undefined && rowCount > GRANULE_ROWS && !capped && !keyPruned) {
        const wideCols: string[] = [];
        for (const col of desc.columns) {
          if (!isWideStringCol(col)) continue;
          const touched = filterSort.has(col.name) || nonGroup.has(col.name) || (hasSortingKey && needed.has(col.name));
          if (touched) wideCols.push(col.name);
        }
        if (wideCols.length > 0) {
          const dedup = `${bpKey}\0${desc.database}\0${desc.table}\0WS`;
          if (!reported.has(dedup)) {
            reported.add(dedup);
            pushAdv(
              {
                code: "A-WIDE-STRING",
                message: `Scan of ${desc.database}.${desc.table} (~${desc.rows} rows) reads wide String column(s) ${listed(wideCols.slice(0, 4))} without a key-column filter or scan limit (§13).`,
                suggestion: advisoryFixFor("A-WIDE-STRING"),
              },
              path,
              originKey,
            );
          }
        }
      }
      continue;
    }
    const nextPath = [...path, "source"];
    if (node.kind === "filter") {
      const added = activePredicates(node.predicates, omitted, flagged);
      const nextFilters = added.length ? [...filters, ...added] : filters;
      const nextNeeded = new Set(needed);
      const nextFS = new Set(filterSort);
      const nextNG = new Set(nonGroup);
      for (const atom of added) {
        exprCols(atom, nextNeeded);
        exprCols(atom, nextFS);
        exprCols(atom, nextNG);
      }
      stack.push({ node: node.source, path: nextPath, branchId, filters: nextFilters, capped: false, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "sort") {
      const nextNeeded = new Set(needed);
      const nextFS = new Set(filterSort);
      const nextNG = new Set(nonGroup);
      for (const k of node.keys) {
        exprCols(k.expr, nextNeeded);
        exprCols(k.expr, nextFS);
        exprCols(k.expr, nextNG);
      }
      stack.push({ node: node.source, path: nextPath, branchId, filters, capped: false, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "drop" || node.kind === "annotate" || node.kind === "expect") {
      stack.push({ node: node.source, path: nextPath, branchId, filters, capped, needed, filterSort, nonGroup });
      continue;
    }
    if (node.kind === "limit") {
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped: capped || BigInt(node.n) + BigInt(node.offset) <= GRANULE_ROWS, needed, filterSort, nonGroup });
      continue;
    }
    if (node.kind === "limitBy") {
      const nextNeeded = new Set(needed);
      const nextFS = new Set(filterSort);
      const nextNG = new Set(nonGroup);
      for (const b of node.by) {
        nextNeeded.add(b);
        nextFS.add(b);
        nextNG.add(b);
      }
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped: false, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "distinct") {
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped: false, needed, filterSort, nonGroup: new Set(needed) });
      continue;
    }
    if (node.kind === "latestBy") {
      const nextNeeded = new Set(needed);
      const nextFS = new Set(filterSort);
      const nextNG = new Set(nonGroup);
      for (const e of node.key) { exprCols(e, nextNeeded); exprCols(e, nextFS); exprCols(e, nextNG); }
      for (const k of node.orderBy) { exprCols(k.expr, nextNeeded); exprCols(k.expr, nextFS); exprCols(k.expr, nextNG); }
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped: false, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "explode") {
      const nextNeeded = new Set(needed);
      const nextFS = new Set(filterSort);
      const nextNG = new Set(nonGroup);
      nextNeeded.delete(node.as);
      nextFS.delete(node.as);
      nextNG.delete(node.as);
      nextNeeded.add(node.column);
      if (needed.has(node.as) || nonGroup.has(node.as)) nextNG.add(node.column);
      if (filterSort.has(node.as)) nextFS.add(node.column);
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "unpivot") {
      const nextNeeded = new Set(needed);
      const nextFS = new Set(filterSort);
      const nextNG = new Set(nonGroup);
      nextNeeded.delete(node.nameAs);
      nextNeeded.delete(node.valueAs);
      nextFS.delete(node.nameAs);
      nextFS.delete(node.valueAs);
      nextNG.delete(node.nameAs);
      nextNG.delete(node.valueAs);
      for (const col of node.columns) {
        nextNeeded.add(col);
        if (needed.has(node.valueAs) || nonGroup.has(node.valueAs)) nextNG.add(col);
        if (filterSort.has(node.valueAs)) nextFS.add(col);
      }
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "rename") {
      const revExpr = new Map<string, Node>(node.pairs.map(([from, to]) => [to, { kind: "col", name: from }]));
      const revName = new Map<string, string>(node.pairs.map(([from, to]) => [to, from]));
      const mapSet = (set: ReadonlySet<string>): Set<string> => new Set([...set].map((c) => revName.get(c) ?? c));
      stack.push({
        node: node.source,
        path: nextPath,
        branchId,
        filters: filters.length ? filters.map((f) => substituteCols(f, revExpr)) : filters,
        capped,
        needed: mapSet(needed),
        filterSort: mapSet(filterSort),
        nonGroup: mapSet(nonGroup),
      });
      continue;
    }
    if (node.kind === "project") {
      const hasWin = node.exprs.some(([, e]) => exprHasWindowOrShift(e));
      const exprMap = new Map<string, Node>(node.exprs);
      const nextNeeded = new Set<string>();
      const nextFS = new Set<string>();
      const nextNG = new Set<string>();
      if (node.mode === "assign") {
        for (const c of needed) if (!exprMap.has(c)) nextNeeded.add(c);
        for (const c of filterSort) if (!exprMap.has(c)) nextFS.add(c);
        for (const c of nonGroup) if (!exprMap.has(c)) nextNG.add(c);
      }
      for (const [outName, expr] of node.exprs) {
        if (!needed.has(outName) && !exprHasWindowOrShift(expr)) continue;
        const used = new Set<string>();
        exprCols(expr, used);
        for (const c of used) {
          nextNeeded.add(c);
          if (filterSort.has(outName)) nextFS.add(c);
          if (nonGroup.has(outName)) nextNG.add(c);
        }
      }
      stack.push({
        node: node.source,
        path: nextPath,
        branchId,
        filters: !hasWin && filters.length ? filters.map((f) => substituteCols(f, exprMap)) : [],
        capped: hasWin ? false : capped,
        needed: nextNeeded,
        filterSort: nextFS,
        nonGroup: nextNG,
      });
      continue;
    }
    if (node.kind === "aggregate") {
      const nextNeeded = new Set<string>();
      const nextFS = new Set<string>();
      const nextNG = new Set<string>();
      for (const [, kExpr] of node.keys) exprCols(kExpr, nextNeeded);
      if (node.bucket) exprCols(node.bucket.on, nextNeeded);
      for (const [, mExpr] of node.measures) {
        exprCols(mExpr, nextNeeded);
        exprCols(mExpr, nextNG);
      }
      stack.push({ node: node.source, path: nextPath, branchId, filters: [], capped: false, needed: nextNeeded, filterSort: nextFS, nonGroup: nextNG });
      continue;
    }
    if (node.kind === "join" || node.kind === "asofJoin") {
      const rightPath: NodePath = [...path, "right"];
      const leftPath: NodePath = [...path, "left"];
      const rightBranchId = rewIds.get(node.right) ?? "";
      const leftBranchId = rewIds.get(node.left) ?? "";
      const rightInitFilters = node.kind === "asofJoin" ? asofCutoffFilter(node, omitted, flagged) : [];
      const hit = rightInitFilters.length > 0 ? undefined : rightUnfilteredScan(node.right, sources, omitted, flagged);
      if (hit) {
        const rbpKey = branchPathOf(rightPath)?.join(".") ?? "";
        const dedup = `${rbpKey}\0${hit.database}\0${hit.table}\0RIGHT`;
        if (!reported.has(dedup)) {
          reported.add(dedup);
          pushAdv(
            {
              code: "A-RIGHT-UNFILTERED",
              message: `Join reads right-hand table ${hit.database}.${hit.table} (~${hit.rows} rows) without filtering it first (§13).`,
              suggestion: advisoryFixFor("A-RIGHT-UNFILTERED"),
            },
            rightPath,
            `${rightBranchId}\0RIGHT`,
          );
        }
      }
      if (node.how !== "semi" && node.how !== "anti" && !isPreAggregated(node.left) && !isPreAggregated(node.right)) {
        const lKinds = collectSourceKinds(node.left);
        const rKinds = collectSourceKinds(node.right);
        const allKinds = new Set([...lKinds, ...rKinds]);
        const hasRemote = [...allKinds].some((k) => REMOTE_SOURCE_KINDS.has(k));
        const sameSingle = lKinds.size === 1 && rKinds.size === 1 && [...lKinds][0] === [...rKinds][0];
        if (hasRemote && allKinds.size > 1 && !sameSingle) {
          const dedup = `${bpKey}\0FED\0${[...allKinds].sort().join(",")}`;
          if (!reported.has(dedup)) {
            reported.add(dedup);
            pushAdv(
              {
                code: "A-FEDERATED-JOIN",
                message: `Join combines heterogeneous sources (${[...lKinds].join("+") || "unknown"} and ${[...rKinds].join("+") || "unknown"}) without semi-join or pre-aggregation (§13).`,
                suggestion: advisoryFixFor("A-FEDERATED-JOIN"),
              },
              path,
              originKey,
            );
          }
        }
      }
      const lMap = originsRew.get(node.left)!;
      const rMap = originsRew.get(node.right)!;
      const lNeeded = new Set<string>();
      const lFS = new Set<string>();
      const lNG = new Set<string>();
      const rNeeded = new Set<string>();
      const rFS = new Set<string>();
      const rNG = new Set<string>();
      for (const c of lMap.keys()) {
        if (needed.has(c)) lNeeded.add(c);
        if (filterSort.has(c)) lFS.add(c);
        if (nonGroup.has(c)) lNG.add(c);
      }
      if (node.how !== "semi" && node.how !== "anti") {
        for (const c of rMap.keys()) {
          const outName = node.on.includes(c) ? (node.how === "full" ? c : undefined) : (lMap.has(c) ? c + node.rightSuffix : c);
          if (outName === undefined) continue;
          if (needed.has(outName)) rNeeded.add(c);
          if (filterSort.has(outName)) rFS.add(c);
          if (nonGroup.has(outName)) rNG.add(c);
        }
      }
      for (const k of node.on) {
        lNeeded.add(k);
        lNG.add(k);
        rNeeded.add(k);
        rNG.add(k);
      }
      if (node.kind === "join") {
        for (const w of node.where) {
          exprCols(w, lNeeded, "left"); exprCols(w, lFS, "left"); exprCols(w, lNG, "left");
          exprCols(w, rNeeded, "right"); exprCols(w, rFS, "right"); exprCols(w, rNG, "right");
        }
        if (node.knownAt) {
          lNeeded.add(node.knownAt[0]); lNG.add(node.knownAt[0]);
          rNeeded.add(node.knownAt[1]); rNG.add(node.knownAt[1]);
        }
        if (node.recordedAt) {
          lNeeded.add(node.recordedAt[0]); lNG.add(node.recordedAt[0]);
          rNeeded.add(node.recordedAt[1]); rNG.add(node.recordedAt[1]);
        }
      } else {
        lNeeded.add(node.time[0]); lFS.add(node.time[0]); lNG.add(node.time[0]);
        rNeeded.add(node.time[1]); rFS.add(node.time[1]); rNG.add(node.time[1]);
        if (node.recordedAt) {
          if ("left" in node.recordedAt) {
            lNeeded.add(node.recordedAt.left); lFS.add(node.recordedAt.left); lNG.add(node.recordedAt.left);
          }
          rNeeded.add(node.recordedAt.right); rFS.add(node.recordedAt.right); rNG.add(node.recordedAt.right);
        }
        if (node.tieBreak !== "unique") {
          for (const k of node.tieBreak) { exprCols(k.expr, rNeeded); exprCols(k.expr, rFS); exprCols(k.expr, rNG); }
        }
        if (node.validate) {
          exprCols(node.validate.valid, lNeeded, "left"); exprCols(node.validate.valid, lNG, "left");
          exprCols(node.validate.valid, rNeeded, "right"); exprCols(node.validate.valid, rNG, "right");
        }
      }
      stack.push(
        { node: node.right, path: rightPath, branchId: rightBranchId, filters: rightInitFilters, capped: false, needed: rNeeded, filterSort: rFS, nonGroup: rNG },
        { node: node.left, path: leftPath, branchId: leftBranchId, filters: [], capped: false, needed: lNeeded, filterSort: lFS, nonGroup: lNG },
      );
      continue;
    }
    if (node.kind === "union") {
      const transparent = isWithTotalsUnion(node);
      for (let i = node.inputs.length - 1; i >= 0; i--) {
        const inp = node.inputs[i]!;
        stack.push({
          node: inp,
          path: transparent ? path : [...path, "inputs", i],
          branchId: transparent ? branchId : (rewIds.get(inp) ?? ""),
          filters: [],
          capped: false,
          needed,
          filterSort,
          nonGroup,
        });
      }
    }
  }
}

/**
 * A list of floats as it is sent: `isIn` is the `or` of `eq`, and 0 equals -0, where the server's `IN` tells them
 * apart. So a zero in the list is sent as both zeros, the other just after it, and `params` shows the list as sent (S27).
 */
export function bothZeros(items: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const item of items) {
    out.push(item);
    const twin = item === "0" ? "-0" : item === "-0" ? "0" : undefined;
    if (twin && !items.includes(twin) && !out.includes(twin)) out.push(twin);
  }
  return out;
}

const CHK_PARAM_RE = /^_chdf_chk\d+$/;

interface CompiledCheckTemplate {
  readonly law: PendingCheckSpec["laws"][number];
  readonly sql: string;
  readonly join?: { readonly side: "left" | "right"; readonly keys: readonly string[] };
  readonly printerParams: readonly BoundParam[];
  readonly relativeResolved: readonly BoundParam[];
  readonly inlineOrder: readonly string[];
  readonly userOrder: readonly string[];
  readonly extraParams: readonly BoundParam[];
}

/** Reusable compiled plan template independent of bound parameter values (Wave C2, #711). */
export interface CompiledPlanTemplate {
  readonly schema: ParamSchema;
  readonly compiled: Compiled;
  readonly printerParams: readonly BoundParam[];
  readonly relativeResolved: readonly BoundParam[];
  readonly checks: readonly CompiledCheckTemplate[];
  readonly hasNoParams: boolean;
}

/** Compile each pending `expect(..., { check: true })` and `join({ validate: true })` into a runtime check query (§8.3, §8.4, decision 0049). */
function compileChecks(
  pending: readonly PendingCheckSpec[],
  sources: ReadonlyMap<string, readonly Col[]>,
  bindings: ReadonlyMap<string, unknown>,
  quantize: FixedDuration | undefined,
  options: { readonly rewrites?: boolean; readonly now?: bigint; readonly codec: Codec; readonly dicts?: readonly ResolvedDictionary[] },
  checkTemplatesOut?: CompiledCheckTemplate[],
): { readonly checks: readonly CompiledCheck[]; readonly cacheable: boolean } {
  if (!pending.length) return { checks: [], cacheable: true };
  interface SubEntry {
    readonly compiled: Compiled;
    readonly schema: ParamSchema;
    readonly capture?: PrintCapture;
    readonly inlineOrder: readonly string[];
    readonly userOrder: readonly string[];
    readonly hasChkParam: boolean;
  }
  const subCache = new Map<PlanNode, SubEntry>();
  const checks: CompiledCheck[] = [];
  let cacheable = true;
  for (const spec of pending) {
    let entry = subCache.get(spec.source);
    if (!entry) {
      const subCapture: PrintCapture | undefined = checkTemplatesOut
        ? { printerParams: [], relativeResolved: [] }
        : undefined;
      const { compiled, schema } = compileCore(
        spec.source,
        sources,
        bindings,
        quantize,
        { ...options, skipChecks: true, allowUnused: true },
        subCapture,
      );
      const inlineOrder = checkTemplatesOut ? Object.freeze([...schema.inlineParams.keys()]) : [];
      const userOrder = checkTemplatesOut ? Object.freeze([...schema.user.keys()]) : [];
      const hasChkParam = checkTemplatesOut
        ? inlineOrder.some((n) => CHK_PARAM_RE.test(n)) || userOrder.some((n) => CHK_PARAM_RE.test(n))
        : false;
      entry = { compiled, schema, ...(subCapture ? { capture: subCapture } : {}), inlineOrder, userOrder, hasChkParam };
      subCache.set(spec.source, entry);
    }
    const sub = entry.compiled;
    const recordCheck = (
      law: PendingCheckSpec["laws"][number],
      sql: string,
      params: readonly BoundParam[],
      extraParams: readonly BoundParam[],
      join?: { readonly side: "left" | "right"; readonly keys: readonly string[] },
    ): void => {
      checks.push(Object.freeze({ law, sql, params, ...(join ? { join } : {}) }));
      if (checkTemplatesOut) {
        if (entry!.hasChkParam && (law.kind === "between" || law.kind === "in" || law.kind === "matches")) {
          // Extra check param names (_chdf_chk0, _chdf_chk1, ...) depend on whether the colliding user param is bound.
          cacheable = false;
        }
        checkTemplatesOut.push(Object.freeze({
          law,
          sql,
          ...(join ? { join } : {}),
          printerParams: entry!.capture!.printerParams,
          relativeResolved: entry!.capture!.relativeResolved,
          inlineOrder: entry!.inlineOrder,
          userOrder: entry!.userOrder,
          extraParams: Object.freeze(extraParams),
        }));
      }
    };
    for (const law of spec.laws) {
      if (law.kind === "unique") {
        const keyRefs = law.keys.map((k) => `_chdf_chk.${quote(k)}`);
        const notNullWhere = spec.ignoreNullKeys
          ? ` WHERE ${keyRefs.map((r) => `(${r} IS NOT NULL)`).join(" AND ")}`
          : "";
        const sql = `SELECT toUInt64(count()) AS _chdf_bad FROM (SELECT 1 FROM (${sub.sql}) AS _chdf_chk${notNullWhere} GROUP BY ${keyRefs.join(", ")} HAVING count() > 1 LIMIT 1) AS _chdf_dup`;
        recordCheck(law, sql, sub.params, [], spec.join);
      } else if (law.kind === "notNull") {
        const pred = law.columns.map((c) => `(_chdf_chk.${quote(c)} IS NULL)`).join(" OR ");
        const sql = `SELECT toUInt64(count()) AS _chdf_bad FROM (SELECT 1 FROM (${sub.sql}) AS _chdf_chk WHERE ${pred} LIMIT 1) AS _chdf_nul`;
        recordCheck(law, sql, sub.params, []);
      } else if (law.kind === "between") {
        const usedNames = new Set(sub.params.map((p) => p.name));
        let seq = 0;
        const nextName = (): string => {
          while (usedNames.has(`_chdf_chk${seq}`)) seq++;
          const n = `_chdf_chk${seq++}`;
          usedNames.add(n);
          return n;
        };
        const colRef = `_chdf_chk.${quote(law.column)}`;
        const colRt = spec.cols?.find((c) => c.name === law.column)?.rt;
        const baseRt = colRt ? nullable(colRt, false) : undefined;
        const isFixed = baseRt?.text.includes("FixedString(") ?? false;
        const boundSlot = (value: number | string): { readonly type: string; readonly canonical: string; readonly colExpr: string } => {
          if (baseRt && baseRt.kind !== "any") {
            if (isFixed) return { type: "String", canonical: String(value), colExpr: `toString(${colRef})` };
            try {
              const raw = baseRt.kind === "int" && typeof value === "string" ? BigInt(value) : value;
              return { type: slotType(baseRt.text), canonical: canonical(raw, baseRt) as string, colExpr: colRef };
            } catch {
              // Out-of-range integer bound on narrower/unsigned Int: widen to Int128 when exact, else Float64.
              if (baseRt.kind === "int") {
                const intText = typeof value === "string" ? value : Number.isSafeInteger(value) ? String(value) : undefined;
                if (intText !== undefined && /^-?\d+$/.test(intText)) {
                  const big = BigInt(intText);
                  if (big >= -(1n << 127n) && big <= (1n << 127n) - 1n) {
                    return { type: "Int128", canonical: intText, colExpr: `toInt128(${colRef})` };
                  }
                }
              }
            }
          }
          if (typeof value === "string" && (!baseRt || baseRt.kind === "any" || baseRt.kind === "string")) {
            return { type: "String", canonical: value, colExpr: colRef };
          }
          return { type: "Float64", canonical: String(value), colExpr: `toFloat64(${colRef})` };
        };
        const conds: string[] = [];
        const extraParams: BoundParam[] = [];
        if (law.min !== undefined) {
          const loSpec = boundSlot(law.min);
          const pLo = nextName();
          const loOp = law.minExclusive ? ">" : ">=";
          conds.push(`${loSpec.colExpr} ${loOp} {${pLo}:${loSpec.type}}`);
          extraParams.push(Object.freeze({ name: pLo, type: loSpec.type, value: loSpec.canonical }));
        }
        if (law.max !== undefined) {
          const hiSpec = boundSlot(law.max);
          const pHi = nextName();
          const hiOp = law.maxExclusive ? "<" : "<=";
          conds.push(`${hiSpec.colExpr} ${hiOp} {${pHi}:${hiSpec.type}}`);
          extraParams.push(Object.freeze({ name: pHi, type: hiSpec.type, value: hiSpec.canonical }));
        }
        const pred = `(${colRef} IS NOT NULL) AND NOT coalesce((${conds.join(" AND ")}), 0)`;
        const sql = `SELECT toUInt64(count()) AS _chdf_bad FROM (SELECT 1 FROM (${sub.sql}) AS _chdf_chk WHERE ${pred} LIMIT 1) AS _chdf_rng`;
        recordCheck(law, sql, Object.freeze([...sub.params, ...extraParams]), extraParams);
      } else if (law.kind === "in") {
        const usedNames = new Set(sub.params.map((p) => p.name));
        let seq = 0;
        while (usedNames.has(`_chdf_chk${seq}`)) seq++;
        const pIn = `_chdf_chk${seq}`;
        const colRef = `_chdf_chk.${quote(law.column)}`;
        const colRt = spec.cols?.find((c) => c.name === law.column)?.rt;
        const baseRt = colRt ? nullable(colRt, false) : undefined;
        const isFixed = baseRt?.text.includes("FixedString(") ?? false;
        const isEnum = baseRt?.kind === "enum";
        const cmpCol = isFixed || isEnum ? `toString(${colRef})` : colRef;
        let arrType: string;
        let items: readonly string[];
        if (isFixed || isEnum) {
          arrType = "Array(String)";
          items = law.values.map((v) => String(v));
        } else if (baseRt && baseRt.kind !== "any") {
          arrType = slotType(`Array(${baseRt.text})`);
          const converted: string[] = [];
          for (const v of law.values) {
            try {
              const raw = baseRt.kind === "int" && typeof v === "string" ? BigInt(v) : v;
              converted.push(canonical(raw, baseRt) as string);
            } catch {
              // Value outside column's representable domain can never match any row.
            }
          }
          items = baseRt.kind === "float" ? bothZeros(converted) : converted;
        } else {
          const allStr = law.values.every((v) => typeof v === "string");
          const allBool = law.values.every((v) => typeof v === "boolean");
          arrType = allStr ? "Array(String)" : allBool ? "Array(Bool)" : "Array(Float64)";
          items = law.values.map((v) => String(v));
        }
        const pred = items.length === 0
          ? `(${colRef} IS NOT NULL)`
          : `(${colRef} IS NOT NULL) AND NOT coalesce((${cmpCol} IN {${pIn}:${arrType}}), 0)`;
        const sql = `SELECT toUInt64(count()) AS _chdf_bad FROM (SELECT 1 FROM (${sub.sql}) AS _chdf_chk WHERE ${pred} LIMIT 1) AS _chdf_in`;
        const extraParams: BoundParam[] = items.length === 0
          ? []
          : [Object.freeze({ name: pIn, type: arrType, value: Object.freeze(items) })];
        recordCheck(
          law,
          sql,
          items.length === 0 ? sub.params : Object.freeze([...sub.params, ...extraParams]),
          extraParams,
        );
      } else if (law.kind === "matches") {
        const usedNames = new Set(sub.params.map((p) => p.name));
        let seq = 0;
        while (usedNames.has(`_chdf_chk${seq}`)) seq++;
        const pPat = `_chdf_chk${seq}`;
        const colRef = `_chdf_chk.${quote(law.column)}`;
        const colRt = spec.cols?.find((c) => c.name === law.column)?.rt;
        const baseText = colRt ? nullable(colRt, false).text : "";
        const textRef = baseText.includes("FixedString(") ? `toString(${colRef})` : colRef;
        const pred = `(${colRef} IS NOT NULL) AND NOT coalesce(match(${textRef}, {${pPat}:String}), 0)`;
        const sql = `SELECT toUInt64(count()) AS _chdf_bad FROM (SELECT 1 FROM (${sub.sql}) AS _chdf_chk WHERE ${pred} LIMIT 1) AS _chdf_rx`;
        const extraParams: BoundParam[] = [Object.freeze({ name: pPat, type: "String", value: law.pattern })];
        recordCheck(law, sql, Object.freeze([...sub.params, ...extraParams]), extraParams);
      }
    }
  }
  return { checks, cacheable };
}

export const isDefaultCompiler = (): boolean => !isApart() && testing.rules === undefined;

function compileCore(
  root: PlanNode,
  sources: ReadonlyMap<string, readonly Col[]>,
  bindings: ReadonlyMap<string, unknown>,
  quantize?: FixedDuration,
  options?: { readonly rewrites?: boolean; readonly now?: bigint; readonly codec?: Codec; readonly skipChecks?: boolean; readonly allowUnused?: boolean; readonly dicts?: readonly ResolvedDictionary[] },
  capture?: PrintCapture,
  checkTemplatesOut?: CompiledCheckTemplate[],
): { readonly compiled: Compiled; readonly schema: ParamSchema; readonly cacheable: boolean } {
  const now = options?.now;
  const codec = options?.codec ?? "row_binary";
  const { bound, schema } = bindWithSchema(root, sources, bindings, undefined, options?.allowUnused === true, options?.dicts);
  const { checks, cacheable } = options?.skipChecks
    ? { checks: [] as readonly CompiledCheck[], cacheable: true }
    : compileChecks(bound.pendingChecks, sources, bindings, quantize, { rewrites: options?.rewrites, now, codec, dicts: options?.dicts }, checkTemplatesOut);
  if (options?.rewrites === false) {
    return {
      compiled: print(bound, quantize, undefined, now, codec, checks, undefined, false, capture),
      schema,
      cacheable,
    };
  }
  // The kernel binds what pass 2 gave, as it bound what it was given, and confirms what a result-preserving rewrite cannot change.
  // Pass 2 reads only parts of a plan pass 1 bound, and what it made: whatever refuses on the way is a refusal of what it made.
  // A rule asks what pass 1 found, and is never answered by binding a part of the plan again: under other rules than the plan's,
  // that could refuse what the plan allows, and done for each filter it would cost the square of the plan's length (L13).
  const { frames, types, facts, proofs } = bound.seen;
  const rewritten = rewrite(root, testing.rules ?? RULES, {
    names: (node) => {
      const cols = frames.get(node);
      return cols ? cols.map((col) => col.name) : fail("E-INTERNAL", `Pass 2 asked for the columns of a ${node.kind} that pass 1 did not bind.`, { suggestion: fixFor("E-INTERNAL") });
    },
    colKind: (node, name) => frames.get(node)?.find((col) => col.name === name)?.rt.kind,
    failable: (predicate) => failable(predicate, (part) => types.get(part)),
    canSemi: (join, deduped) => {
      if (join.how !== "inner" || join.knownAt !== undefined || join.recordedAt !== undefined) return false;
      if (join.where.some((one) => sidesOf(one).size > 1 || failable(one, (part) => types.get(part)))) return false;
      const lf = facts.get(join.left);
      const rf = facts.get(join.right);
      const lp = proofs.get(join.left);
      const rp = proofs.get(join.right);
      if (!lf || !rf || !lp || !rp) return false;
      // Right-side measures/dimensions/identifiers have different drop reasons in `inner` vs `semi` (roles.ts).
      if (rf.roles.measures?.length || rf.roles.dimensions?.length || rf.roles.identifiers?.length) return false;
      const found = meets(join, rp, rf);
      if (found?.verdict === "proved") return true;
      if (join.validate && join.expect !== "1:m") {
        if (found?.source && join.expect !== "1:1" && join.expect !== "m:1") return false;
        return !lp.unique.some((u) => u.verdict === "proved");
      }
      if (!deduped) return false;
      if (found?.source && join.expect !== "1:1" && join.expect !== "m:1") return false;
      const againLeft = !found && join.expect !== "1:1" && join.expect !== "m:1";
      if (againLeft) {
        if (lf.roles.entityKeys || lf.roles.uniqueOrder || lf.roles.tieBreakSeq || lf.roles.uniqueKeys) return false;
        if (lf.roles.measures?.some(([, m]) => m.kind === "additive")) return false;
      }
      return lp.unique.length === 0;
    },
    canPruneAsofRight: (asof) => !bound.fallbackTieBreak?.has(asof),
  });
  let again: Bound;
  try {
    again = rewritten.root === root ? bound : bind(rewritten.root, sources, bindings, undefined, options?.allowUnused === true, options?.dicts);
  } catch (error) {
    if (!(error instanceof ChdfError) || error.code === "E-INTERNAL") throw error;
    return fail("E-INTERNAL", `Rewrite pass produced an invalid plan rejected by the binder: ${error.message}`, { suggestion: fixFor("E-INTERNAL") });
  }
  if (again === bound) {
    return {
      compiled: print(bound, quantize, undefined, now, codec, checks, rewritten.live, true, capture),
      schema,
      cacheable,
    };
  }
  confirm(bound, again);
  return {
    compiled: print(again, quantize, { bound, origin: rewritten.origin }, now, codec, checks, rewritten.live, true, capture),
    schema,
    cacheable,
  };
}

/**
 * The whole compiler: pass 1, pass 2 unless `rewrites` is false, and the SQL of what they give (spec §10). Every plan pass 1 binds
 * has a lowering, so nothing refuses after it but the kernel, which refuses a rewrite that changed what none may (`confirm`).
 */
export function compile(
  root: PlanNode,
  sources: ReadonlyMap<string, readonly Col[]>,
  bindings: ReadonlyMap<string, unknown>,
  quantize?: FixedDuration,
  options?: { readonly rewrites?: boolean; readonly now?: bigint; readonly codec?: Codec; readonly skipChecks?: boolean; readonly allowUnused?: boolean; readonly dicts?: readonly ResolvedDictionary[] },
): Compiled {
  return compileCore(root, sources, bindings, quantize, options).compiled;
}

/** Compile once and capture a reusable `CompiledPlanTemplate` for repeated `.bind()` calls (Wave C2, #711). */
export function compileTemplate(
  root: PlanNode,
  sources: ReadonlyMap<string, readonly Col[]>,
  bindings: ReadonlyMap<string, unknown>,
  quantize?: FixedDuration,
  options?: { readonly rewrites?: boolean; readonly now?: bigint; readonly codec?: Codec; readonly dicts?: readonly ResolvedDictionary[] },
): { readonly compiled: Compiled; readonly template?: CompiledPlanTemplate } {
  const capture: PrintCapture = { printerParams: [], relativeResolved: [] };
  const checkTemplates: CompiledCheckTemplate[] = [];
  const { compiled, schema, cacheable } = compileCore(root, sources, bindings, quantize, options, capture, checkTemplates);
  if (!cacheable) return { compiled };
  const template: CompiledPlanTemplate = Object.freeze({
    schema,
    compiled,
    printerParams: capture.printerParams,
    relativeResolved: capture.relativeResolved,
    checks: Object.freeze(checkTemplates),
    hasNoParams: schema.user.size === 0 && schema.inlineParams.size === 0,
  });
  return { compiled, template };
}

/**
 * Validate and canonicalize only bound parameter values against a cached `CompiledPlanTemplate`,
 * returning a fresh frozen `Compiled` result matching unmemoized `compile()` byte-for-byte (S25, S26, L10, L15).
 */
export function instantiateTemplate(tpl: CompiledPlanTemplate, bindings: ReadonlyMap<string, unknown>): Compiled {
  if (tpl.hasNoParams && bindings.size === 0 && tpl.checks.length === 0) return tpl.compiled;
  const { params, unbound, inlineCount } = resolveBindings(tpl.schema, bindings, false, undefined, true);
  const base = tpl.compiled;
  let checks: readonly CompiledCheck[] = base.checks;
  if (tpl.checks.length > 0) {
    const inlineBound = new Map<string, BoundParam>();
    for (let i = 0; i < inlineCount; i++) inlineBound.set(params[i]!.name, params[i]!);
    const userBound = new Map<string, BoundParam>();
    for (let i = inlineCount; i < params.length; i++) userBound.set(params[i]!.name, params[i]!);
    const rebuilt: CompiledCheck[] = [];
    for (let i = 0; i < tpl.checks.length; i++) {
      const ct = tpl.checks[i]!;
      const checkParams: BoundParam[] = [];
      for (let j = 0; j < ct.printerParams.length; j++) checkParams.push(ct.printerParams[j]!);
      for (let j = 0; j < ct.inlineOrder.length; j++) {
        const p = inlineBound.get(ct.inlineOrder[j]!);
        if (p) checkParams.push(p);
      }
      for (let j = 0; j < ct.userOrder.length; j++) {
        const p = userBound.get(ct.userOrder[j]!);
        if (p) checkParams.push(p);
      }
      for (let j = 0; j < ct.relativeResolved.length; j++) checkParams.push(ct.relativeResolved[j]!);
      for (let j = 0; j < ct.extraParams.length; j++) checkParams.push(ct.extraParams[j]!);
      rebuilt.push(Object.freeze({
        law: ct.law,
        sql: ct.sql,
        params: Object.freeze(checkParams),
        ...(ct.join ? { join: ct.join } : {}),
      }));
    }
    checks = Object.freeze(rebuilt);
  }
  const outParams = tpl.printerParams.length === 0 && tpl.relativeResolved.length === 0
    ? Object.freeze(params)
    : Object.freeze([...tpl.printerParams, ...params, ...tpl.relativeResolved]);
  const out: Compiled = {
    planHash: base.planHash,
    irVersion: base.irVersion,
    compilerVersion: base.compilerVersion,
    sql: base.sql,
    wireSql: base.wireSql,
    codec: base.codec,
    params: outParams,
    unbound: Object.freeze(unbound),
    settings: base.settings,
    opaque: base.opaque,
    get map(): readonly SourceMapEntry[] {
      return base.map;
    },
    ...(base.asOf === undefined ? {} : { asOf: base.asOf }),
    relative: base.relative,
    checks,
    ledger: base.ledger,
  };
  Object.defineProperty(out, INSPECT, { value: () => formatCompiledSummary(out) });
  return Object.freeze(out);
}

/**
 * Whether an expression can make the query fail, by what the printer writes for it: decimal arithmetic, which is exact or fails
 * (S13), checked casts (A18), decimal reductions that can overflow (S13), and a comparison of a decimal of more than 38 digits
 * with one of other places, which the newer servers can fail (spec §17, S27). `typeOf` gives the type of a part of it, as pass 1
 * bound it; a part with none that can be relied on is taken to be able to fail, so it stays where it was written. A loop over
 * each node once (L13).
 */
function failable(root: Node, typeOf: (part: Node) => RType | null | undefined): boolean {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const node = value as Node & { kind: string; op?: string; lhs?: Node; rhs?: Node; arg?: Node; to?: string; kernel?: string; args?: readonly Node[] };
    if (node.kind === "subquery" || node.kind === "inSubquery") return true;
    if (node.kind === "decimalDiv") return true;
    // A sum, a difference or a product with a decimal on either side and no float is a decimal (S13).
    if (node.kind === "bin" && /^(ADD|SUB|MUL)$/.test(node.op!) && (typeOf(node)?.kind ?? "decimal") === "decimal") return true;
    if (node.kind === "bin" && /^(EQ|EQ_NULL_SAFE|NEQ|LT|LTE|GT|GTE)$/.test(node.op!)) {
      const [a, b] = [typeOf(node.lhs!), typeOf(node.rhs!)];
      if (!a || !b || (a.kind === "decimal" && b.kind === "decimal" && Math.max(a.bits ?? 0, b.bits ?? 0) > 38 && a.scale !== b.scale)) return true;
    }
    if (node.kind === "cast") {
      const arg = typeOf(node.arg!);
      const to = nodeType.get(node) ?? typeOf(node);
      if (!arg || !to) return true;
      const safe =
        to.text === "String" ||
        (arg.kind === "date" && to.text === "Date32") ||
        (to.kind === "float" && arg.kind !== "string") ||
        arg.text === to.text ||
        (/int|float|decimal/.test(arg.kind) && widenedType(arg).text === node.to);
      if (!safe) return true;
    }
    if (node.kind === "agg" && /^(sum|mean|wavg)$/.test(node.kernel!) && node.args?.some((part) => (typeOf(part)?.kind ?? "decimal") === "decimal")) return true;
    for (const part of Object.values(value)) todo.push(part);
  }
  return false;
}

/**
 * The kernel check after pass 2 (spec §10): the schema, the roles, the parameters and the ledger of the plan pass 2 gave are those
 * of the plan it was given. A position on the chain is not compared, since a rewrite moves verbs: what a role drop or a ledger
 * entry says is. A difference is a defect of the compiler, `E-INTERNAL`, and never of the chain.
 */
export function confirm(before: Bound, after: Bound): void {
  const same = (what: string, of: (bound: Bound) => unknown): void => {
    const [was, is] = [canonicalText(of(before)), canonicalText(of(after))];
    if (was !== is) fail("E-INTERNAL", `Rewrite pass altered plan ${what}: ${was} became ${is}.`, { suggestion: fixFor("E-INTERNAL") });
  };
  same("schema", (bound) => bound.cols.map((col) => [col.name, col.rt.text, col.rt.nullable === true, col.rt.kind]));
  // By name: a parameter is listed where pass 1 first meets it, which a rewrite that moves a predicate earlier changes.
  const byName = <T extends { readonly name: string }>(list: readonly T[]): T[] => [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  same("parameters", (bound) => [byName(bound.params), byName(bound.unbound), [...bound.omitted].sort(), [...bound.flagged].sort()]);
  same("roles", (bound) => {
    const { roles, inferred, dropped } = report(bound.facts);
    return [roles, inferred, dropped.map(({ verb: _verb, ...drop }) => drop)];
  });
  same("ledger", (bound) => {
    const { laws, entries } = ledgerOf(bound.proof);
    return [laws, entries.map(({ verb: _verb, path: _path, ...entry }) => entry)];
  });
}
