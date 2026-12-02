// The reference interpreter against the server (spec §14, "Property-based"; issue #34).
//
//   - generated cases: the compiler's SQL on a real ClickHouse against test/reference.ts, shrunk when they differ
//   - the fixtures: every dogfood question and the frames of the engine tests, against their pinned answers
//   - mutants: compiler bugs injected into the SQL, each found by the search and shrunk to a small plan
//   - what is known to disagree, pinned and closed both ways, on each server by its version
//
//   CHDF_REFERENCE_CASES   how many generated cases the differential test runs. Default 250, about two seconds;
//                          a long run is `CHDF_REFERENCE_CASES=5000 node --test test/reference.test.ts`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { coverage } from "../dogfood/coverage.ts";
import { fixture, NOW } from "../dogfood/fixture.ts";
import { questions } from "../dogfood/queries.ts";
import { DATABASE as DOGFOOD, spec as dogfoodSpec } from "../dogfood/tables.ts";
import { uses } from "../dogfood/uses.ts";
import { ChdfError, count, lit, loadPlan, param, t, wireParams, type BindValue } from "../src/index.ts";
import type { Plan } from "../src/plan.ts";
import { testing } from "../src/rewrite.ts";
import { corpus } from "./corpus.ts";
import { KNOWN, LIMITS, Lab, MUTANTS, STATISTIC_TOLERANCE, WRONG_REWRITES, accepts, asofSample, compare, exprSample, joinSample, limitBySample, numericSample, orderedRowSample, planData, reductionSample, reference, refusals, resampleSample, rollTimeSample, sample, stands, statistics, temporalSample, timeSample, unionSample, type Verdict } from "./differential.ts";
import { engine, tablesIn } from "./fixture.ts";
import { DATABASE, REFERENCE_NOW, bindingsOf, frameOf, generateCase, reached, sentOf, show, shrink, sizeOf, type Case, type X } from "./generate.ts";
import { INDETERMINATE, UNSPECIFIED, interpret, parseType, type Table } from "./reference.ts";
import { mapFaults, stagesOf, writtenAgain } from "./sourcemap.ts";
import { REWRITE_MOST } from "../src/sql.ts";

const CASES = Number(process.env["CHDF_REFERENCE_CASES"] ?? 250);
/** The engine tests' two tables, in a database of this file's own: a cell of the matrix runs both files at once on one server. */
const FIXTURE = "market_ref";
const { trades, wide } = tablesIn(FIXTURE);
const db = engine(FIXTURE);
const lab = new Lab(db);

/** Whether a case fails, for the shrinker: a candidate that is no longer a plan does not. */
const fails = (verdict: (c: Case) => Verdict) => (c: Case): boolean => {
  try {
    // A required parameter left without its bind is not a plan to run either.
    if (frameOf(c).sql().unbound.some((p) => p.required)) return false;
  } catch (error) {
    if (error instanceof ChdfError || error instanceof TypeError) return false;
    throw error;
  }
  return verdict(c).kind === "disagree";
};

/** A failing case as a report: shrunk, with what differs and the SQL that was sent. */
function report(seed: number | string, c: Case, verdict: (c: Case) => Verdict): string {
  const least = shrink(c, fails(verdict));
  const said = verdict(least);
  const { verbs, rows, columns } = sizeOf(least);
  return `seed ${seed}, shrunk to ${verbs} verbs over ${rows} rows of ${columns} columns:\n${show(least)}\n${said.kind === "disagree" ? `${said.what}\n${said.sql}` : said.kind}`;
}

// ---- the generator ----------------------------------------------------------------------------

reached.clear();
const cases = Array.from({ length: CASES }, (_, i) => sample(i + 1));
/** The join seeds within which a wrong rewrite that only changes rows must be found (L3). */
const REWRITES_FOUND_WITHIN = 1000;
/** The join case of each seed the comparison accepts (`joinCase`): drawn here too, so that what it reaches is reached. */
const joins = Array.from({ length: CASES }, (_, i) => [i + 1, joinSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The A18 expression case of each seed (`exprCase`): drawn here too, so that every A18 member is reached. */
const exprs = Array.from({ length: CASES }, (_, i) => [i + 1, exprSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The T5 temporal case of each seed (`temporalCase`): drawn here too, so that every T5 member is reached. */
const temporals = Array.from({ length: CASES }, (_, i) => [i + 1, temporalSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The T2 resample case of each seed (`resampleCase`): drawn here too, so that Frame.resample, Resampled.agg and Frame.cached are reached. */
const resamples = Array.from({ length: CASES }, (_, i) => [i + 1, resampleSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The T4 ordered-row case of each seed (`orderedRowCase`): drawn here too, so that Frame.latestBy, shift, diff and pctChange are reached. */
const orderedRows = Array.from({ length: CASES }, (_, i) => [i + 1, orderedRowSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The T3e rolling-time-window case of each seed (`rollTimeCase`): drawn here too, covering Date, DateTime, DateTime64, Nullable, and S17. */
const rollTimes = Array.from({ length: CASES }, (_, i) => [i + 1, rollTimeSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The J3 union case of each seed (`unionCase`): drawn here too, so that Frame.union is reached and held to the interpreter. */
const unions = Array.from({ length: CASES }, (_, i) => [i + 1, unionSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The J2 as-of join case of each seed (`asofCase`): drawn here too, so that Frame.asofJoin is reached and held to the interpreter. */
const asofs = Array.from({ length: CASES }, (_, i) => [i + 1, asofSample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);
/** The V1 limitBy case of each seed (`limitByCase`): drawn here too, so that Frame.limitBy is reached and held to the interpreter. */
const limitBys = Array.from({ length: CASES }, (_, i) => [i + 1, limitBySample(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);

/** The kinds of receiver each interface of the contracts is offered on, and the grain. */
const OFFERED: Readonly<Record<string, { readonly grain: "row" | "agg"; readonly kinds: RegExp }>> = {
  CoreOps: { grain: "row", kinds: /./ },
  OrderOps: { grain: "row", kinds: /./ },
  NumericOps: { grain: "row", kinds: /^(int|float|decimal)$/ },
  FloatOps: { grain: "row", kinds: /^float$/ },
  BoolOps: { grain: "row", kinds: /^bool$/ },
  TimeAccessors: { grain: "row", kinds: /^time$/ },
  StringAccessors: { grain: "row", kinds: /^string$/ },
  DateAccessors: { grain: "row", kinds: /^date$/ },
  ArrayAccessors: { grain: "row", kinds: /^array$/ },
  MapAccessors: { grain: "row", kinds: /^map$/ },
  CommonKernels: { grain: "row", kinds: /./ },
  OrderKernels: { grain: "row", kinds: /./ },
  NumericKernels: { grain: "row", kinds: /^(int|float|decimal)$/ },
  BoolKernels: { grain: "row", kinds: /^bool$/ },
  AggOps: { grain: "agg", kinds: /./ },
};
const CONSTRUCTORS: Readonly<Record<string, string>> = { count: "count", rowNumber: "rowNumber", rank: "rank", denseRank: "denseRank", ago: "ago", lit: "lit", expr: "expr", when: "when", param: "param", "ParamBuilder.optional": "param.optional", "law.unique": "law.unique", "law.notNull": "law.notNull", "law.causal": "law.causal" };

/**
 * Built, and not something a generated plan can reach. Closed both ways: a name here that the generator
 * reaches, or that is no longer built, fails the test, and so does a built member that is not here and not reached.
 */
const NOT_A_PLAN: Readonly<Record<string, string>> = {
  loadPlan: "reads a plan; the L15 property in test/load.test.ts loads every generated plan",
  canonicalize: "writes a plan; the interpreter is handed every plan as these bytes",
  "toSource (chdf/source)": "writes a plan as text; test/source.test.ts reads every generated plan back from it",
  "parseSource (chdf/source)": "reads a plan from its text; test/source.test.ts and the L15 property read every generated plan with it",
  planHash: "a fingerprint, not a meaning",
  tableRef: "the source of every generated plan, not a verb",
  catalog: "a source of frames, as tableRef is: test/catalog.test.ts holds its frames to the ones tableRef makes",
  "Catalog.db": "the namespaces of a catalog, not a part of a plan",
  "Catalog.catalogVersion": "a fingerprint of the catalog, not a part of a plan",
  "Catalog.table": "a table by name, not a part of a plan",
  "Catalog.frame": "a frame over a plan that exists already: test/bind.test.ts holds it to the frame the verbs made",
  "TableHandle.database": "the name of a table",
  "TableHandle.table": "the name of a table",
  "TableHandle.opened": "a table of a snapshot is always open",
  "TableHandle.open": "returns the frame it is: there is nothing to read",
  "Frame.advise": "reads a plan and adds nothing to it: test/catalog.test.ts holds it to S25",
  "Frame.roles": "reads a plan and adds nothing to it: test/roles.test.ts holds it to §8.1",
  "Frame.info": "describes a plan's columns and adds nothing to it: test/info.test.ts holds it to §4.4",
  "Frame.checkCausal": "checks a plan against declared roles and adds nothing to it (§8.2): test/causal.test.ts holds it",
  fn: "a server function, which only the server can evaluate: test/engine.test.ts pins what it lowers to",
  aggFn: "a server aggregate, which only the server can evaluate: test/engine.test.ts pins what it lowers to",
  sql: "a raw fragment, which only the server can read: test/engine.test.ts pins what it lowers to",
  "Catalog.info": "describes a catalog's tables, not a part of a plan: test/info.test.ts holds it",
  "Frame.ledger": "a report of what a plan proves and relies on, not a part of it: test/evidence.test.ts holds it",
  "Frame.schema": "asks the server for the result schema, not a part of a plan: test/terminals.test.ts holds it",
  "Frame.estimate": "asks the server for a query cost estimate, not a part of a plan: test/terminals.test.ts holds it",
  "Frame.explain": "asks the server for an EXPLAIN plan, not a part of a plan: test/terminals.test.ts holds it",
  "Frame.values": "bounded discovery terminal returning distinct/counted column values (§4.4, §4.5): test/m3.test.ts holds it",
  "Frame.describe": "bounded discovery terminal returning per-column summary profile (§4.4, §4.5): test/m3.test.ts holds it",
  "Frame.collect": "executes a plan and returns a Table, not a part of a plan: test/terminals.test.ts holds it",
  "Frame.head": "executes a bounded prefix of a plan, not a part of a plan: test/terminals.test.ts holds it to L6",
  "Frame.show": "prints a bounded preview of a plan, not a part of a plan: test/terminals.test.ts holds it to L6",
  "Frame.scalar": "executes a plan and returns one scalar value, not a part of a plan: test/terminals.test.ts holds it",
  "Frame.stream": "streams result batches of a plan, not a part of a plan: test/terminals.test.ts holds it",
  "Frame.toArrow": "executes a plan and returns ArrowStream IPC bytes, not a part of a plan: test/terminals.test.ts holds it",
  asc: "sugar for a sort key descriptor (§3.1 rule 7, decision 0080): test/syn1.test.ts holds it to sortBy/orderBy",
  desc: "sugar for a sort key descriptor (§3.1 rule 7, decision 0080): test/syn1.test.ts holds it to sortBy/orderBy",
  "SortOps.asc": "sugar for a sort key descriptor on a row expression (decision 0080): test/syn1.test.ts holds it",
  "SortOps.desc": "sugar for a sort key descriptor on a row expression (decision 0080): test/syn1.test.ts holds it",
  "Frame.leftJoin": "sugar for join(..., { how: 'left' }) (§3.1 rule 7, decision 0080): test/syn1.test.ts holds it",
  "Frame.semiJoin": "sugar for join(..., { how: 'semi' }) (§3.1 rule 7, decision 0080): test/syn1.test.ts holds it",
  "Frame.antiJoin": "sugar for join(..., { how: 'anti' }) (§3.1 rule 7, decision 0080): test/syn1.test.ts holds it",
  where: "predicate-typed formula sugar over expr (§5.4, decision 0081): test/expr.test.ts holds it to the fluent form",
  "Frame.withRoles": "says what the columns mean and writes no SQL: test/roles.test.ts holds every generated plan with one in it to the SQL of the plan without",
  rolesOf: "the roles of a plan that exists already: test/roles.test.ts holds it to the roles of the chain that wrote the plan",
  "Catalog.annotate": "a catalog with more roles declared, not a part of a plan",
  "guide (chdf/guide)": "documentation, in its own entry point",
  "Builders.planOf": "pack constructor extracting a PlanNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.exprOf": "pack constructor extracting an ExprNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.frame": "pack constructor wrapping a PlanNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.row": "pack constructor wrapping an ExprNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.agg": "pack constructor wrapping an Agg ExprNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.ident": "a classifier",
  "Builders.fnName": "a classifier",
  "TypeSpecs.Hint": "a String to the server: its suggestions never reach a plan",
  "TypeSpecs.opaque": "a type outside the modelled subset: the interpreter does not model it either",
  connect: "opens a live connection, not a part of a plan: test/wire.test.ts holds it to §9.1",
  "Connection.capabilities": "probed server capabilities, not a part of a plan: test/wire.test.ts holds it",
  "Connection.attach": "attaches an offline frame to a connection, not a part of a plan",
  "Connection.view": "a parameterized server view, which only a live server defines: test/wire.test.ts pins its SQL",
  "Connection.query": "a raw SQL query source, which only a live server defines: test/wire.test.ts pins its SQL",
  "Connection.inline": "an inline row table source, tested on live ClickHouse in test/wire.test.ts",
  "Connection.observe": "bounded discovery observation loader returning a new frozen connection (§4.5, L14/observed): test/m3.test.ts and test/catalog.test.ts hold it",
  "Connection.doctor": "a server capability report, not a part of a plan",
  "Connection.disconnect": "closes a connection, not a part of a plan",
  "Table.numRows": "a result table property, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.columns": "a result table schema, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.meta": "a result table metadata record, not a part of a plan",
  "Table.col": "a result table column lookup, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.rows": "a result table row iterator, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.toArrow": "encodes a result table to ArrowStream IPC bytes (§9.3): test/arrow.test.ts holds it to L4",
  "Table.detach": "transfers result buffers and invalidates the table (§9.7): test/wire.test.ts holds it",
  "Column.info": "a result column descriptor, not a part of a plan",
  "Column.length": "a result column length, not a part of a plan",
  "Column.nullCount": "a result column null count, not a part of a plan",
  "Column.storage": "a result column backing storage, not a part of a plan: test/wire.test.ts holds it to L5",
  "Column.validity": "a result column validity bitmap, not a part of a plan: test/wire.test.ts holds it to L5",
  "Column.get": "reads one cell of a result column, not a part of a plan: test/wire.test.ts holds it to L5",
  "Column.toFloat64Array": "checked numeric conversion on a result column: test/wire.test.ts holds it to L5",
  "DecimalValue.unscaled": "an exact decimal value component (L5): test/wire.test.ts holds it",
  "DecimalValue.scale": "an exact decimal value component (L5): test/wire.test.ts holds it",
  "DecimalValue.toString": "formats an exact decimal value without float (L5): test/wire.test.ts holds it",
  "InstantValue.ticks": "an exact instant value component (L5): test/wire.test.ts holds it",
  "InstantValue.precision": "an exact instant value component (L5): test/wire.test.ts holds it",
  "InstantValue.tz": "an exact instant value timezone (L5): test/wire.test.ts holds it",
  "InstantValue.toISOString": "formats an exact instant value (L5): test/wire.test.ts holds it",
  "DateValue.days": "an exact date value component (L5): test/wire.test.ts holds it",
  "DateValue.toISOString": "formats an exact date value (L5): test/wire.test.ts holds it",
  "DynamicAccessors.is": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.dt": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.inRange": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.at": "untyped dynamic frame accessor; generator draws typed tables",
  "createModel (chdf/model)": "declarative semantic model constructor (decision 0082): test/model.test.ts holds it to core plans",
  "summarize (chdf/model)": "declarative summarization sugar expanding to core plan nodes (decision 0082): test/model.test.ts holds it",
  "rollup (chdf/model)": "role-driven roll-up sugar expanding to core plan nodes (decision 0082): test/model.test.ts holds it",
  "validateRequest (chdf/model)": "untrusted JSON AnalyticalRequest validator (L8, L11; decision 0082): test/model.test.ts holds it",
  "fromRequest (chdf/model)": "validated JSON AnalyticalRequest planner (L8, L11; decision 0082): test/model.test.ts holds it",
  "semanticOverlay (chdf/model)": "snapshot semantic overlay serializer (decision 0082): test/model.test.ts holds it",
  "SemanticModel.db": "semantic table namespace map (decision 0082): test/model.test.ts holds it",
  "SemanticModel.summarize": "declarative summarization over a named table (decision 0082): test/model.test.ts holds it",
  "SemanticModel.rollup": "role-driven roll-up over a named table (decision 0082): test/model.test.ts holds it",
  "SemanticModel.request": "validated JSON AnalyticalRequest planner (decision 0082): test/model.test.ts holds it",
  "SemanticModel.validateRequest": "untrusted JSON AnalyticalRequest validator (decision 0082): test/model.test.ts holds it",
  "SemanticModel.describe": "semantic model metadata descriptor (decision 0082): test/model.test.ts holds it",
  "SemanticModel.toOverlay": "snapshot semantic overlay serializer (decision 0082): test/model.test.ts holds it",
  "SemanticTable.database": "semantic table database name",
  "SemanticTable.table": "semantic table name",
  "SemanticTable.frame": "underlying core Frame of a semantic table",
  "SemanticTable.measures": "declared measure names on a semantic table",
  "SemanticTable.dimensions": "declared derived dimension names on a semantic table",
  "SemanticTable.relations": "declared relation names on a semantic table",
  "SemanticTable.summarize": "declarative summarization over a semantic table (decision 0082): test/model.test.ts holds it",
  "SemanticTable.rollup": "role-driven roll-up over a semantic table (decision 0082): test/model.test.ts holds it",
  "verifyManifest (chdf/sealed)": "strict sealed manifest validator (L11; decision 0083): test/sealed.test.ts holds it",
  "bindSealedParams (chdf/sealed)": "client-side sealed parameter validator and binder (§12.2; decision 0083): test/sealed.test.ts holds it",
  "createEndpointTransport (chdf/sealed)": "compiler-free sealed HTTP endpoint transport (§12.2; decision 0083): test/sealed.test.ts holds it",
  "createSealedClient (chdf/sealed)": "compiler-free sealed query client (§12.2; decision 0083): test/sealed.test.ts holds it",
  "seal (chdf/seal)": "build-time query sealer emitting manifests and server artifacts (§12.2; decision 0083): test/sealed.test.ts holds it",
  "pruneHashes (chdf/seal)": "build-time deployed hash pruner (§12.2; decision 0083): test/sealed.test.ts holds it",
  "SealedClient.manifest": "verified sealed manifest property (decision 0083): test/sealed.test.ts holds it",
  "SealedClient.queries": "indexed sealed query map property (decision 0083): test/sealed.test.ts holds it",
  "SealedClient.call": "pure sealed parameter binder returning SealedCall (L10; decision 0083): test/sealed.test.ts holds it",
  "SealedClient.run": "executes a sealed query by alias or hash (§12.2; decision 0083): test/sealed.test.ts holds it",
  "SealedClient.options": "executes a sealed parameter options query (§12.2; decision 0083): test/sealed.test.ts holds it",
  "toLocal (chdf/local)": "in-memory local subset entry point over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.filter": "in-memory local filter over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.select": "in-memory local column selection over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.sortBy": "in-memory local S2 sort over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.head": "in-memory local head returning a Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.groupBy": "in-memory local groupBy().agg() over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.collect": "in-memory local collect returning a Table (§5.7, M5 #49): test/local.test.ts holds it",
};

/**
 * Built, and not compiled yet (issue #26). Each of these makes its node of the plan, and `sql()` on a plan that holds
 * the node refuses by name, so there is no SQL to send a server and nothing to hold the interpreter to. The generator
 * draws none of them: a plan it drew with one would be a case no engine could answer.
 *
 * Closed three ways. A member here that the generator reaches, or that is no longer built, fails the test below. So
 * does a built member that is neither reached nor listed. And so does a member here whose use in dogfood/uses.ts
 * compiles: the day a lowering lands, its line goes, and the generator and the interpreter take the verb on.
 */
const NOT_COMPILED: readonly string[] = [];

/** Expression nodes of a generated expression. */
const nodesOf = (x: X): number => (x.x === "call" ? 1 + nodesOf(x.on) + x.args.reduce((n, arg) => n + ("x" in arg ? nodesOf(arg) : 1), 0) : x.x === "is" ? 1 + nodesOf(x.on) : 1);
/** Every parameter an expression names. */
const paramsOf = (x: X): string[] => (x.x === "param" ? [x.name] : x.x === "is" ? paramsOf(x.on) : x.x === "call" ? [...paramsOf(x.on), ...x.args.flatMap((arg) => ("x" in arg ? paramsOf(arg) : "p" in arg ? [arg.p] : []))] : []);
/** Every column an expression names. */
const namesOf = (x: X): string[] => (x.x === "col" ? [x.name] : x.x === "is" ? namesOf(x.on) : x.x === "call" ? [...namesOf(x.on), ...x.args.flatMap((arg) => ("x" in arg ? namesOf(arg) : []))] : []);
/** Whether a case assigns a column larger than the bound on what a stage writes again, and a later verb filters, sorts or groups on it. */
function usesLarge(c: Case): boolean {
  const large = new Set<string>();
  for (const step of c.steps) {
    const used = step.verb === "filter" ? step.predicates.flatMap(namesOf) : step.verb === "sortBy" ? step.keys.flatMap((key) => (typeof key.by === "string" ? [key.by] : namesOf(key.by))) : step.verb === "agg" ? [...(step.keys ?? []), ...step.measures.flatMap(([, x]) => namesOf(x))] : [];
    if (used.some((name) => large.has(name))) return true;
    if (step.verb === "assign" || step.verb === "selectAs") for (const [name, x] of step.exprs) if (nodesOf(x) > REWRITE_MOST) large.add(name);
  }
  return false;
}

/** The tail of decision 0039's point 9, as its last step: a column named after an input column, and another expression that reads that column. */
function hider(c: Case): "itself" | "not" | undefined {
  const last = c.steps.at(-1);
  if (last?.verb !== "assign" || last.exprs.length !== 2 || last.exprs[1]![0] !== "zz0") return undefined;
  const [[name, x]] = last.exprs as [readonly [string, X]];
  if (x.x === "lit") return "not";
  return x.x === "call" && x.method === "eq" && x.on.x === "col" && x.on.name === name ? "itself" : undefined;
}
/** The same assign with a literal for the column named after an input column, which then reads nothing. */
const readingNothing = (step: Case["steps"][number]): Case["steps"][number] => (step.verb === "assign" ? { ...step, exprs: [[step.exprs[0]![0], { x: "lit", value: 1, type: "UInt8" }], ...step.exprs.slice(1)] } : step);
/** The same assign with the column named after an input column reading that column itself. */
const readingItself = (step: Case["steps"][number]): Case["steps"][number] => (step.verb === "assign" ? { ...step, exprs: [[step.exprs[0]![0], { x: "call", method: "eq", on: { x: "col", name: step.exprs[0]![0] }, args: [{ x: "col", name: step.exprs[0]![0] }] }], ...step.exprs.slice(1)] } : step);
/** Whether the last verb of a case is in the stage that reads the table. */
function tableStage(c: Case): boolean {
  const frame = frameOf(c);
  const { stage } = stagesOf(frame.sql(), frame.toIR());
  return stage.at(-1) === stage[0];
}

test("the generator reaches every built verb, expression, reduction, constructor and type", () => {
  const types = new Set([...cases, ...exprs.map(([, c]) => c)].flatMap((c) => c.columns.map(([, type]) => type)).flatMap((type) => type.match(/[A-Za-z]+\d*/g) ?? []).map((name) => name.replace(/^Enum8$/, "Enum")));
  const called = [...reached].map((entry) => entry.split(":"));
  const reaches = (member: string): boolean => {
    const [owner, ...rest] = member.split(".") as [string, ...string[]];
    const name = rest.length ? rest.join(".") : undefined;
    if (CONSTRUCTORS[member]) return reached.has(CONSTRUCTORS[member]);
    if (owner === "TypeSpecs") return types.has(name!);
    if (owner === "Frame" || owner === "Grouped" || owner === "Resampled") return reached.has(member);
    const offered = OFFERED[owner];
    return offered !== undefined && called.some(([grain, kind, method]) => grain === offered.grain && offered.kinds.test(kind ?? "") && method === name);
  };
  const built = coverage().members.filter((m) => m.status === "built").map((m) => m.name);
  assert.ok(built.length > 80, `${built.length} members are built`);
  const unreached = built.filter((member) => !reaches(member));
  // A member built after this was written lands here until the generator draws it and the interpreter evaluates it.
  assert.deepEqual(unreached.sort(), [...Object.keys(NOT_A_PLAN), ...NOT_COMPILED].sort(), "built and not reached by the generator, against the lists of what cannot be and of what has no lowering yet");
  for (const member of NOT_COMPILED) {
    // Its use builds a plan, as "built" means (dogfood/coverage.ts), and compiling that plan refuses by name.
    const frame = uses[member]!() as unknown as { sql(): unknown };
    assert.throws(() => frame.sql(), /^ChdfError: E-CAPABILITY: Compiling /, `${member} compiles now: take it off NOT_COMPILED, and have the generator draw it and the interpreter evaluate it`);
  }
  for (const verb of ["filter", "select", "drop", "rename", "assign", "sortBy", "limit", "distinct", "distinctValues", "valueCounts", "groupBy", "agg", "pipe", "untyped", "typed", "bind"]) {
    assert.ok(reached.has(`Frame.${verb}`) && built.includes(`Frame.${verb}`), verb);
  }
  // The cells that refused until decisions/0026 are drawn now: each of its conversions is in the SQL of some case.
  const sent = cases.map((c) => frameOf(c).sql().sql);
  const converted = { "neg of UInt64 or UInt128": /negate\(toInt(128|256)\(/, "a wide integer beside a float": / [-+*] toFloat64\(|\(toFloat64\((?:[^()]|\([^()]*\))*\) [-+*] /, "pow of a wide base": /pow\(toFloat64\(/, "pow under a wide exponent": /pow\(.*, toFloat64\(/ };
  for (const [what, shape] of Object.entries(converted)) assert.ok(sent.some((sql) => shape.test(sql)), `no generated case holds ${what}`);
  // Presence flags (spec §10): plans compiled without an optional parameter, which whoever runs them sets in some and omits in others,
  // with a flag beside an and, beside an or, on a criterion under a not, in a reduction's where and in each guard, and in no other
  // spelling (decisions 0030 and 0032): a flag is only ever compared with 0 or with 1, and none stands under a not.
  const late = cases.filter((c) => bindingsOf(c, true).size);
  assert.ok(late.length >= CASES / 25, `${late.length} cases leave a parameter unbound`);
  assert.ok(late.some((c) => Object.keys(sentOf(c)).length) && late.some((c) => Object.keys(sentOf(c)).length < bindingsOf(c, true).size), "a parameter left unbound is set in one case and omitted in another");
  const flag = "\\{_chdf_set_\\w+:UInt8\\}";
  const flagged = {
    "beside an and": `\\(${flag} = 0 OR `, "beside an or": `\\(${flag} = 1 AND `, "on a criterion under a not": `\\(${flag} = [01] (?:OR|AND) \\(NOT `, "in a reduction's where": `If\\(\\(${flag}|\\(if\\(\\(${flag}`,
    "in a guard before an or whose every operand may go": `${flag} = 0\\)? AND `, "in a guard before an and whose every operand may go": `${flag} = 1\\)? OR `,
  };
  for (const [what, shape] of Object.entries(flagged)) assert.ok(sent.some((sql) => new RegExp(shape).test(sql)), `no generated case holds a presence flag ${what}`);
  for (const sql of sent) {
    assert.ok(!sql.replace(new RegExp(`${flag} = [01]\\b`, "g"), "").includes("_chdf_set_"), `a presence flag in a spelling that is not one of the four: ${sql}`);
    for (let at = sql.indexOf("(NOT "); at >= 0; at = sql.indexOf("(NOT ", at + 1)) {
      let [depth, to] = [0, at];
      do depth += sql[to] === "(" ? 1 : sql[to] === ")" ? -1 : 0; while (depth > 0 && ++to < sql.length);
      assert.ok(!sql.slice(at, to).includes("_chdf_set_"), `a presence flag under a not: ${sql}`);
    }
  }
  // Staging (decision 0039): the chains that now share a stage are drawn, each counted where the source map puts the two verbs in
  // one SELECT, and so are the shapes staging has a rule for: a column past the bound, a projection after a reduction of every
  // row (joined and not), a column built from such a reduction that the server could fold, and a reduction behind a presence
  // flag used inside a new expression or followed by distinct.
  const staged = cases.map((c) => {
    const frame = frameOf(c);
    return stagesOf(frame.sql(), frame.toIR());
  });
  const projection = /^(project|drop|rename)$/;
  /** Cases where a node of kind `first` is followed, at once or `anywhere` later, by one of kind `then`, the two in one stage, or `apart`. */
  const sharing = (first: RegExp, then: RegExp, anywhere = false, apart = false, keyless = false) =>
    staged.filter(({ kinds, stage, keyless: none }) => kinds.some((kind, j) => then.test(kind) && kinds.some((before, i) => i < j && (anywhere || i === j - 1) && first.test(before) && (!keyless || none[i]) && (stage[i] === stage[j]) !== apart))).length;
  const flaggedMeasure = (c: Case, then: (step: Case["steps"][number], measures: Set<string>) => boolean) => {
    const late = new Set([...bindingsOf(c, true).keys()]);
    const measures = new Set<string>();
    for (const step of c.steps) {
      if (step.verb !== "agg" && measures.size && then(step, measures)) return true;
      if (step.verb === "agg") for (const [name, x] of step.measures) if (paramsOf(x).some((p) => late.has(p))) measures.add(name);
    }
    return false;
  };
  // The reductions decision 0041 lowered, counted by the calls of each in the measures.
  const callsIn = (c: Case): X[] => {
    const out: X[] = [];
    const walk = (x: X): void => {
      if (x.x === "call") {
        out.push(x);
        walk(x.on);
        for (const arg of x.args) if ("x" in arg) walk(arg);
      } else if (x.x === "is") walk(x.on);
    };
    for (const step of c.steps) if (step.verb === "agg") for (const [, x] of step.measures) walk(x);
    return out;
  };
  const holding = (test: (x: X & { x: "call" }) => boolean) => cases.filter((c) => callsIn(c).some((x) => x.x === "call" && test(x))).length;
  const ddofOf = (x: X & { x: "call" }) => x.args.flatMap((arg) => ("o" in arg ? [arg.o["ddof"]] : []))[0];
  const drawn = {
    "var or std, ddof 1": holding((x) => (x.method === "var" || x.method === "std") && ddofOf(x) === 1),
    "var or std, ddof 0": holding((x) => (x.method === "var" || x.method === "std") && ddofOf(x) === 0),
    "cov": holding((x) => x.method === "cov"),
    "corr": holding((x) => x.method === "corr"),
    "wavg": holding((x) => x.method === "wavg"),
    "sum with minCount, or sumOrNull": holding((x) => x.method === "sumOrNull" || (x.method === "sum" && x.args.some((arg) => "o" in arg))),
    "a reduction under distinct": holding((x) => x.method === "distinct"),
    "a reduction of two arguments under distinct": holding((x) => x.method === "distinct" && x.on.x === "call" && /^(cov|corr|wavg)$/.test(x.on.method)),
    "a filter after a grouping, in its HAVING": sharing(/^aggregate$/, /^filter$/, true),
    "a sort after a grouping, in its stage": sharing(/^aggregate$/, /^sort$/, true),
    "a projection after a projection, in its stage": sharing(projection, projection),
    "an aggregate after a projection, in its stage": sharing(projection, /^aggregate$/),
    "a sort after distinct, in its stage": sharing(/^distinct$/, /^sort$/, true),
    "a projection after a limit, in its stage": sharing(/^limit$/, projection),
    "a projection after a reduction of every row, in its stage": sharing(/^aggregate$/, projection, true, false, true),
    "a projection after a reduction of every row, in a stage of its own": sharing(/^aggregate$/, projection, true, true, true),
    "a computed column written again": cases.filter((c) => writtenAgain(frameOf(c).sql(), frameOf(c).toIR()) > 0).length,
    [`a column of more than ${REWRITE_MOST} expression nodes that a later verb uses`]: cases.filter(usesLarge).length,
    "a comparison over a reduction of every row, some range empty, moved or kept": cases.filter((c) => c.steps.some((step, i) => step.verb === "agg" && step.keys === null && c.steps.slice(i + 1).some((later) => later.verb === "assign" && later.exprs.some(([, x]) => x.x === "call" && /^(between|and)$/.test(x.method))))).length,
    "a reduction of every row whose only measure is a null test or an empty list of a reduction": cases.filter((c) => c.steps.some((step) => step.verb === "agg" && step.keys === null && step.measures.length === 1 && step.measures[0]![1].x === "call" && /^(isNull|notNull|isIn)$/.test((step.measures[0]![1] as { method: string }).method))).length,
    "a reduction behind a presence flag, used inside a not": cases.filter((c) => flaggedMeasure(c, (step, measures) => (step.verb === "selectAs" || step.verb === "assign") && step.exprs.some(([, x]) => x.x !== "col" && namesOf(x).some((name) => measures.has(name))))).length,
    "a reduction behind a presence flag, followed by distinct": cases.filter((c) => flaggedMeasure(c, (step) => step.verb === "distinct")).length,
    "a computed column named after an input column another expression reads, which reads it itself, joined in the stage that reads the table where a literal would not": cases.filter((c) => hider(c) === "itself" && tableStage(c) && !tableStage({ ...c, steps: [...c.steps.slice(0, -1), readingNothing(c.steps.at(-1)!)] })).length,
    "a computed column named after an input column another expression reads, which does not, in a stage of its own where reading itself would join": cases.filter((c) => hider(c) === "not" && !tableStage(c) && tableStage({ ...c, steps: [...c.steps.slice(0, -1), readingItself(c.steps.at(-1)!)] })).length,
  };
  for (const [what, n] of Object.entries(drawn)) assert.ok(n >= CASES / 50, `${n} generated cases hold ${what}: ${JSON.stringify(drawn)}`);
  if (process.env["CHDF_REFERENCE_REPORT"]) console.log(JSON.stringify(drawn));
  // And the edges are in the data: NULL, NaN, both zeros, the infinities, the ends of the integers, the empty string and the empty table.
  const cells = cases.flatMap((c) => c.rows.flat());
  for (const edge of [null, NaN, -0, Infinity, -Infinity, "", 127n, -128n, 18446744073709551615n, -(2n ** 255n)]) assert.ok(cells.some((cell) => Object.is(cell, edge)), `no cell is ${show(edge)}`);
  assert.ok(cases.some((c) => c.rows.length === 0), "no table is empty");
  assert.ok(cases.some((c) => new Set(c.rows.map((row) => show(row))).size < c.rows.length), "no table repeats a row");
});

test("the generator's tail moves nothing before it: the chain of a case with its tail taken off is the chain the generator draws with no tail", () => {
  let tails = 0;
  for (let seed = 1; seed <= 400; seed++) {
    for (const options of [{}, { names: hostileNames, strings: hostileValues }]) {
      const whole = generateCase(seed, options);
      const base = generateCase(seed, { ...options, tails: false });
      assert.equal(show({ ...whole, steps: whole.steps.slice(0, base.steps.length) }), show(base), `seed ${seed}`);
      if (whole.steps.length > base.steps.length) tails++;
    }
  }
  assert.ok(tails > 200, `${tails} of 800 cases have a tail`);
});

test("the generator is a function of its seed, and what it draws again is named", () => {
  for (const seed of [1, 7, 42]) assert.equal(show(generateCase(seed)), show(generateCase(seed)));
  assert.notEqual(show(generateCase(1)), show(generateCase(2)));
  for (const why of refusals.keys()) assert.ok(why in UNSPECIFIED || why in INDETERMINATE, why);
});

// ---- generated cases ------------------------------------------------------------------------------

test("a generated table arrives on the server as the interpreter reads it", () => {
  for (const [i, c] of cases.slice(0, 60).entries()) {
    const bare = { ...c, steps: [] };
    const verdict = lab.check(bare);
    assert.equal(verdict.kind, "agree", `seed ${i + 1}: ${show(bare)}\n${verdict.kind === "disagree" ? verdict.what : ""}`);
  }
});

test("S2, S3, S4, S5, S11, S12, S14, S15, S19, S21, S24, S25, S26 [property]: on generated plans and tables the compiler's SQL on the server gives the rows the reference interpreter gives", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  for (const [i, c] of cases.entries()) {
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(i + 1, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: CASES, open: 0, disagree: 0 });
  // What a known limit of this server let through (spec §17), counted: none on the embedded engine or under the defaults.
  for (const issue of lab.limited.keys()) assert.ok(LIMITS.some((limit) => limit.issue === issue), issue);
  if (!lab.oldAnalyzerOff) assert.equal(lab.limited.size, 0);
  // The statistical kernels, held to their tolerance (decision 0041): what was compared, and the largest difference seen.
  console.log(`statistics compared: ${statistics.compared}, ${statistics.exact} of them exactly; largest difference ${statistics.largest} of their size, against a tolerance of ${STATISTIC_TOLERANCE}`);
  console.log(`known limits let through: ${JSON.stringify(Object.fromEntries(lab.limited))} over ${CASES} cases, ${lab.oldAnalyzerOff ? "on a server with the old analyzer, run with it off" : "where no limit applies"}`);
});

test("S3, S4, S5, S11, S12, S14, S21 [property]: on generated tables, one reduction of every row or of each group by what decision 0041 lowered, under distinct too, gives on the server the rows the reference interpreter gives", () => {
  // The cases above reach these kernels among everything else a chain holds. These are nothing else: var, std, cov, corr, wavg, sum
  // with minCount, mean, quantile and count, over the columns of numbers of each seed's table, where the ends of the types are.
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  let compared = 0;
  for (let seed = 1; seed <= CASES; seed++) {
    const c = reductionSample(seed);
    if (!c) continue;
    compared++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the reductions`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: compared, open: 0, disagree: 0 });
  // A seed gives no case where its table has no number, or where the answer is one the spec leaves open or the order of the rows
  // decides (float-sum-order, float-statistic-range): two in three are compared.
  assert.ok(compared * 3 >= CASES * 2, `${compared} of ${CASES} reduction cases were compared`);
  console.log(`reductions compared: ${compared} of ${CASES}`);
});

test("S6, S7, S8, S9, S27 [property]: on generated tables, a join of the table with itself, each side a chain the generator draws, gives on the server the rows the reference interpreter gives", () => {
  // The cases above have no join. These are (`joinCase`): each kind, keys that are NULL, NaN, both zeros and repeated, keys of two
  // integer types, NULL-safe keys, a condition on the right side and in an inner join one on both, a side that is any chain, and a
  // join of a join.
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  for (const [seed, c] of joins) {
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the joins`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: joins.length, open: 0, disagree: 0 });
  // A seed gives no case where the two sides share no column whose types compare, or where the answer is one the spec leaves open.
  assert.ok(joins.length * 2 >= CASES, `${joins.length} of ${CASES} join cases were compared`);
  const sent = joins.map(([, c]) => frameOf(c).sql().sql);
  const steps = joins.flatMap(([, c]) => c.steps.filter((step): step is Extract<Case["steps"][number], { verb: "join" }> => step.verb === "join"));
  const drawn: Readonly<Record<string, number>> = {
    "an inner join": steps.filter((step) => step.how === "inner").length,
    "a left join": steps.filter((step) => step.how === "left").length,
    "a full join": steps.filter((step) => step.how === "full").length,
    "a semi join": steps.filter((step) => step.how === "semi").length,
    "an anti join": steps.filter((step) => step.how === "anti").length,
    "NULL-safe keys": steps.filter((step) => step.nullsEqual).length,
    "two keys": steps.filter((step) => step.on.length > 1).length,
    "a condition": steps.filter((step) => step.where.length).length,
    "a side that is a chain": steps.filter((step) => step.right.length).length,
    "a float key": sent.filter((sql) => / ON .*if\(isNaN\(/.test(sql)).length,
    "keys of two integer types": sent.filter((sql) => / ON .*toU?Int\d+\(/.test(sql)).length,
    "a join of a join": joins.filter(([, c]) => c.steps.filter((step) => step.verb === "join").length > 1).length,
    "a right side that is a join": steps.filter((step) => step.right.some((one) => one.verb === "join")).length,
  };
  for (const [what, n] of Object.entries(drawn)) assert.ok(n >= CASES / 100, `${what}: ${n} of ${joins.length} join cases`);
  console.log(`joins compared: ${joins.length} of ${CASES}; ${JSON.stringify(drawn)}`);
});

test("L3 [property]: on generated plans, the SQL with pass 2's rewrites and the SQL without them each give the rows the reference interpreter gives, so each gives the other's", () => {
  // Pass 2 moves the predicates of a filter that reads a join into its inputs: the join cases are where it has something to do,
  // and the generator draws a filter after a join half the time, its predicates on one side or both (`joinCase`).
  let rewritten = 0;
  for (const [seed, c] of [...cases.map((one, i) => [i + 1, one] as const), ...joins]) {
    const frame = frameOf(c);
    if (frame.sql().sql === frame.sql({ rewrites: false }).sql) continue;
    rewritten++;
    for (const rewrites of [true, false]) {
      const verdict = lab.check(c, undefined, { rewrites });
      if (verdict.kind === "disagree") assert.fail(report(`${seed}, compiled ${rewrites ? "with" : "without"} rewrites`, c, (x) => lab.check(x, undefined, { rewrites })));
    }
  }
  assert.ok(rewritten * 10 >= joins.length, `pass 2 rewrote ${rewritten} of ${joins.length} join cases`);
  // A wrong rewrite that keeps everything the kernel confirms and changes the rows is found here, within the seeds it takes.
  let found: number | undefined;
  testing.rules = [WRONG_REWRITES["into the right side of a left join"]!];
  try {
    for (let seed = 1; seed <= REWRITES_FOUND_WITHIN && found === undefined; seed++) {
      const c = joinSample(seed);
      if (c && lab.check(c).kind === "disagree") found = seed;
    }
  } finally {
    testing.rules = undefined;
  }
  assert.ok(found !== undefined, `a predicate on the right side moved into the right side of a left join was not found within ${REWRITES_FOUND_WITHIN} join seeds`);
  console.log(`rewritten: ${rewritten} of ${joins.length} join cases; the wrong rewrite found at join seed ${found}`);
});

test("S13, S14, S27 [property]: on generated tables of numbers, the arithmetic and the quotient of decimals, floordiv and mod, a decimal compared with an integer or with a decimal of other places, and the mean and the wavg of a decimal give on the server the rows the reference interpreter gives, or fail as it says they fail", () => {
  // The cases above meet a decimal in one column of twenty. These are nothing else (`numericCase`): decimals of each size, integers
  // of each width and sign and floats, the ends of each type among their values, under what decision 0045 lowered.
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "exact arithmetic in 128 bits": /\(toDecimal128\((?:[^()]|\([^()]*\))*\) [-+*] toDecimal128\(/,
    "exact arithmetic in 256 bits, brought back as it is": /toDecimal128\(\(toDecimal256\((?:[^()]|\([^()]*\))*\) [-+*] toDecimal256\(/,
    "exact arithmetic in 256 bits, brought back under a NULL": /toDecimal128\(ifNull\(_chdf_x, toDecimal256\(0, toUInt8\(\d+\)\)\), toUInt8\(\d+\)\)\), \[\(toDecimal256\((?:[^()]|\([^()]*\))*\) [-+*] toDecimal256\(/,
    "arithmetic with an operand of more than 128 bits, 0 under a NULL": /if\((or\()?isNull\(_chdf_[xy]\).*, NULL, \((toDecimal256\()?if\(/,
    "a quotient by the server's own": /\(toDecimal(128|256)\((?:[^()]|\([^()]*\))*\) \/ nullIf\(/,
    "a quotient by the server's own, brought back under a NULL": /toDecimal128\(ifNull\(_chdf_x, toDecimal256\(0, toUInt8\(\d+\)\)\), toUInt8\(\d+\)\)\), \[round\(\(toDecimal256\(/,
    "a quotient by divideDecimal": /round\(divideDecimal\(/,
    "floordiv or mod of a signed integer": /(intDivOrNull|moduloOrNull)\(_chdf_x, _chdf_y\)/,
    "floordiv or mod of an unsigned integer": /(intDivOrNull|moduloOrNull)\(_chdf_\d+\./,
    "floordiv or mod of a float": /floor\((_chdf_x \/ _chdf_y|.* \/ nullIf\()/,
    "a decimal beside an integer": /toInt256\((floor|ceil)\(/,
    "two decimals of different places": /\(toDecimal256\((?:[^()]|\([^()]*\))*\) (=|!=|<|<=|>|>=) toDecimal256\(/,
    "the mean of a decimal": /sum(Distinct)?\(.*(count|uniqExact)\(/s,
    "the wavg of a decimal": /sum\(.* \* .*sum\(/s,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  let [compared, failing] = [0, 0];
  for (let seed = 1; seed <= CASES; seed++) {
    const c = numericSample(seed);
    if (!c) continue;
    compared++;
    const sql = frameOf(c).sql().sql;
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(sql)) held[what]!++;
    if (reference(c).failure) failing++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the numerics`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: compared, open: 0, disagree: 0 });
  // A seed gives no case where its table has no column the draw needs, or where the answer is one the spec leaves open
  // (decimal-past-256, float-mod-range, float-sum-order): half and more are compared.
  assert.ok(compared * 2 >= CASES, `${compared} of ${CASES} numeric cases were compared`);
  // Not vacuous: each way a lowering is written is among them, and so are cases the reference says fail (error 407).
  for (const [what, n] of Object.entries(held)) assert.ok(n >= CASES / 100, `${n} numeric cases hold ${what}: ${JSON.stringify(held)}`);
  assert.ok(failing >= CASES / 100, `${failing} numeric cases fail with the overflow error`);
  console.log(`numerics compared: ${compared} of ${CASES}, ${failing} of them failing with the overflow error; ${JSON.stringify(held)}`);
});

test("S15, S26 [property]: on generated tables of times, ago() beside a time and last() give on the server, as of one now, the rows the reference interpreter gives at that now, at every length drawn, at the bounds and between them (#229)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const held = { ago: 0, last: 0, now: 0 };
  const backs = new Set<string>();
  for (let seed = 1; seed <= CASES; seed++) {
    const c = timeSample(seed);
    const compiled = frameOf(c).sql({ now: REFERENCE_NOW });
    const names = compiled.params.map((p) => p.name).filter((name) => /^_chdf_(ago\d+|now)$/.test(name));
    if (!names.length) continue;
    // The relative times are resolved, and none is left for whoever runs the query.
    assert.deepEqual([compiled.relative, compiled.asOf], [[], REFERENCE_NOW], `seed ${seed}`);
    if (names.includes("_chdf_now")) held.now++;
    if (c.steps.some((step) => step.verb === "last")) held.last++;
    if (JSON.stringify(c.steps, (_key, v) => (typeof v === "bigint" ? String(v) : v)).includes('"x":"ago"')) held.ago++;
    for (const relative of frameOf(c).sql().relative) backs.add(relative.back.ns);
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the times`, c, (x) => lab.check(x)));
  }
  assert.equal(verdicts.disagree, 0);
  // Not vacuous: both constructors, now itself, and every length the generator has.
  for (const [what, n] of Object.entries(held)) assert.ok(n >= CASES / 20, `${n} cases hold ${what}: ${JSON.stringify(held)}`);
  assert.ok(backs.size >= 8, `${backs.size} lengths drawn`);
  console.log(`relative times compared: ${verdicts.agree} agree, ${verdicts.open} open; ${JSON.stringify(held)}`);
});

test("S11, S19, S27 [property]: on generated tables with strings, floats, arrays, maps and casts, every A18 expression lowering and approximate reduction agrees with the reference interpreter (#240)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "str.len": /lengthUTF8\(/,
    "str.upper": /upperUTF8\(/,
    "str.slice": /substringUTF8\(/,
    "str.endsWith": /endsWith\(/,
    "str.like": /like\(/,
    "bytes.len or arr.len": /length\(/,
    "bytes.slice": /substring\(/,
    "arr.at": /arrayElementOrNull\(/,
    "arr.contains": /has\(/,
    "arr.map": /arrayMap\(/,
    "arr.filter": /arrayFilter\(/,
    "map.at": /mapContains\(/,
    "map.keys": /mapKeys\(/,
    "when": /multiIf\(/,
    "fillNull": /ifNull\(/,
    "isNaN": /isNaN\(/,
    "cast": /(accurateCast|toFloat32|toString)\(/,
    "approx nunique": /\buniq(If)?\(/,
    "approx quantile": /\bquantileOrNull\(/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of exprs) {
    const sql = frameOf(c).sql().sql;
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the A18 exprs`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: exprs.length, open: 0, disagree: 0 });
  assert.ok(exprs.length * 2 >= CASES, `${exprs.length} of ${CASES} A18 expression cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no A18 expression case held ${what}: ${JSON.stringify(held)}`);
  console.log(`A18 expressions compared: ${exprs.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S15 [property]: on generated tables of dates and zoned times, dt.year..second, dt.floor, plus and minus agree with the reference interpreter (#239)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "toYear": /\btoYear\(/,
    "toMonth": /\btoMonth\(/,
    "toDayOfMonth": /\btoDayOfMonth\(/,
    "toHour": /\btoHour\(/,
    "toMinute": /\btoMinute\(/,
    "toSecond": /\btoSecond\(/,
    "floor sub-day": /\bpositiveModulo\(/,
    "floor day/cal": /\btoDate32\(/,
    "add/sub days": /\b(add|subtract)Days\(/,
    "add/sub months": /\b(add|subtract)Months\(/,
    "add/sub seconds": /\b(add|subtract)Seconds\(/,
    "add/sub sub-second": /\b(add|subtract)(Milliseconds|Microseconds|Nanoseconds)\(/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of temporals) {
    const sql = frameOf(c).sql().sql;
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the T5 temporals`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: temporals.length, open: 0, disagree: 0 });
  assert.ok(temporals.length * 2 >= CASES, `${temporals.length} of ${CASES} T5 temporal cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T5 temporal case held ${what}: ${JSON.stringify(held)}`);
  console.log(`T5 temporals compared: ${temporals.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S15/buckets, S16 [property]: on generated tables of dates and times, resample() with left/right labels, zero/locf/linear fills, stalenessCap, and by keys agrees with the reference interpreter (#230)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "direct group (fill none)": /^(?!.*WITH _chdf_r).* GROUP BY /s,
    "grid CTE (filled)": /\bWITH _chdf_r\d+ AS \(/,
    "dense range": /\barrayJoin\(range\(toUInt64\(/,
    "locf/linear argMaxIf": /\bargMaxIf\(tuple\(/,
    "linear argMinIf": /\bargMinIf\(tuple\(/,
    "stalenessCap guard": /\bmaxIf\(/,
    "date bucket cast": /\btoDateTime64\(toDate32\(/,
    "calendar step": /\baddMonths\(/,
    "by-partitioned join": /tuple\(_chdf_g\d+\./,
    "HAVING count() > 0": /\bHAVING count\(\) > 0\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of resamples) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} resample source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the resamples`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: resamples.length, open: 0, disagree: 0 });
  assert.ok(resamples.length * 2 >= CASES, `${resamples.length} of ${CASES} T2 resample cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T2 resample case held ${what}: ${JSON.stringify(held)}`);
  console.log(`T2 resamples compared: ${resamples.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S1, S10 [property]: on generated tables, shift(), diff(), pctChange(), and latestBy() agree with the reference interpreter (#232)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "lagInFrame": /\blagInFrame\(/,
    "leadInFrame": /\bleadInFrame\(/,
    "shift PARTITION BY": /\bOVER \(PARTITION BY /,
    "shift unpartitioned": /\bOVER \(ORDER BY /,
    "pctChange div": / \/ toFloat64\(/,
    "latestBy argMax": /\bargMax\(tuple\(/,
    "latestBy argMin": /\bargMin\(tuple\(/,
    "latestBy tupleElement": /\btupleElement\(/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  let advised = 0;
  let uniquePick = 0;
  for (const [seed, c] of orderedRows) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} ordered-row source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    if (c.steps.some((s) => s.verb === "latestBy")) {
      if (frame.advise().some((a) => a.code === "A-NONUNIQUE-ORDER")) advised++;
      else uniquePick++;
    }
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the ordered-rows`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: orderedRows.length, open: 0, disagree: 0 });
  assert.ok(orderedRows.length * 2 >= CASES, `${orderedRows.length} of ${CASES} T4 ordered-row cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T4 ordered-row case held ${what}: ${JSON.stringify(held)}`);
  assert.ok(advised >= 1 && uniquePick >= 1, `latestBy advice split: advised=${advised}, unique=${uniquePick}`);
  console.log(`T4 ordered-rows compared: ${orderedRows.length} of ${CASES}; advised=${advised}, unique=${uniquePick}; ${JSON.stringify(held)}`);
});

test("S17 [property]: on generated tables of dates and times, roll() over time with closed right/both, Nullable times, by partitions, minPeriods, and joint/perLeaf agrees with the reference interpreter (#259)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "RANGE frame": /\bASC NULLS LAST RANGE BETWEEN \d+ PRECEDING AND CURRENT ROW\)/,
    "DateTime64 ticks": /\breinterpretAsInt64\(/,
    "DateTime ticks": /\btoInt64\(toUInt32\(/,
    "Date ticks": /\btoInt32\(/,
    "Nullable isolation": /\bisNull\(/,
    "minPeriods guard": / >= [123]\)/,
    "widened scan pushdown": /\bWHERE\b[\s\S]+\) AS _chdf_1 WHERE\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of rollTimes) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} roll.time source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the roll-times`, c, (x) => lab.check(x)));
    if (shapes["widened scan pushdown"]!.test(compiled.sql)) {
      const unopt = lab.check(c, undefined, { rewrites: false });
      if (unopt.kind === "disagree") assert.fail(report(`${seed} of the roll-times (rewrites: false)`, c, (x) => lab.check(x, undefined, { rewrites: false })));
    }
  }
  assert.deepEqual(verdicts, { agree: rollTimes.length, open: 0, disagree: 0 });
  assert.ok(rollTimes.length * 2 >= CASES, `${rollTimes.length} of ${CASES} T3e roll-time cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T3e roll-time case held ${what}: ${JSON.stringify(held)}`);
  console.log(`T3e roll-times compared: ${rollTimes.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("§5.2 [property]: on generated tables, union() of 2–3 frames with reordered columns, constant -0/0 floats (#181), branch ORDER/LIMIT/DISTINCT/agg, nested unions, and column pruning agrees with the reference interpreter (#234)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "UNION ALL": /\bUNION ALL\b/,
    "materialize float": /\bmaterialize\(/,
    "3-way or nested": /\bUNION ALL\b.*\bUNION ALL\b/,
    "branch LIMIT": /\bLIMIT \d+\)\s*UNION ALL/,
    "branch DISTINCT": /\bSELECT DISTINCT\b.*\bUNION ALL\b/,
    "branch GROUP BY": /\bGROUP BY\b.*\bUNION ALL\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of unions) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} union source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the unions`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: unions.length, open: 0, disagree: 0 });
  assert.ok(unions.length * 2 >= CASES, `${unions.length} of ${CASES} J3 union cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no J3 union case held ${what}: ${JSON.stringify(held)}`);
  console.log(`J3 unions compared: ${unions.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S20 [property]: on generated tables, asofJoin() across left/inner, backward/forward, allowExact, tolerance + scan pushdown, S10 tieBreak, validateMatch, empty on, Nullable/float keys, and Date/DateTime/DateTime64 agrees with the reference interpreter (#233)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "backward argMaxIf": /\bargMaxIf\(/,
    "forward argMinIf": /\bargMinIf\(/,
    "S10 dedup argMax": /\bargMax\(tuple\(/,
    "allowExact false": /_chdf_s` DESC\b/,
    "validateMatch enum": /Enum8\('valid' = 1, 'invalid' = 2, 'unmatched' = 3\)/,
    "empty on": /\bOVER \(ORDER BY\b/,
    "partitioned on": /\bOVER \(PARTITION BY\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of asofs) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} asofJoin source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the asofs`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: asofs.length, open: 0, disagree: 0 });
  assert.ok(asofs.length * 2 >= CASES, `${asofs.length} of ${CASES} J2 asofJoin cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no J2 asofJoin case held ${what}: ${JSON.stringify(held)}`);
  console.log(`J2 asofJoins compared: ${asofs.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("§5.2, S5 [property]: on generated tables, limitBy() across single/multi by, offset, n=0..3, Nullable and float (-0/0/NaN) keys, and downstream limit/filter/agg agrees with the reference interpreter (#243)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "LIMIT n BY": /\bLIMIT \d+ BY /,
    "LIMIT n OFFSET m BY": /\bLIMIT \d+ OFFSET \d+ BY /,
    "S5 float key": /\bLIMIT \d+(?: OFFSET \d+)? BY [^;]*if\(isNaN\(/,
    "LIMIT BY then LIMIT": /\bLIMIT \d+(?: OFFSET \d+)? BY .*\bLIMIT \d+(?: OFFSET \d+)?$/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of limitBys) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} limitBy source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the limitBys`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: limitBys.length, open: 0, disagree: 0 });
  assert.ok(limitBys.length * 2 >= CASES, `${limitBys.length} of ${CASES} V1 limitBy cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no V1 limitBy case held ${what}: ${JSON.stringify(held)}`);
  console.log(`V1 limitBys compared: ${limitBys.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("a known limit of the server is let through exactly where it applies, and its smallest case still fails so there: the day it stops, the allowance goes", () => {
  for (const limit of LIMITS) {
    const frame = frameOf(limit.case);
    const before = lab.limited.get(limit.issue) ?? 0;
    assert.equal(lab.check(limit.case).kind, "agree", limit.issue);
    if (lab.oldAnalyzerOff) {
      assert.equal(lab.limited.get(limit.issue), before + 1, `${limit.issue}: let through, and counted`);
      assert.throws(() => db.query(frame.sql().sql, wireParams(frame.sql())), /\bCode: 59\b/, `${limit.issue}: ${limit.title}. If it no longer fails, the limit goes from LIMITS and spec §17.`);
    } else {
      // Anywhere else the case is held as any other: it agrees, and nothing is let through.
      assert.equal(lab.limited.get(limit.issue) ?? 0, before, `${limit.issue}: nothing let through where the limit does not apply`);
    }
  }
});

test("a known limit lets through its own signature and nothing wider: an error 59 that names another column's type, or a statement that is also wrong with the analyzer on, is a disagreement", () => {
  // A table with a column named 0 (String) and a time d. Each mutant stands for a compiler bug, written into the SQL.
  const c: Case = { table: "limit_narrow", columns: [["0", "String"], ["n", "Float32"], ["d", "DateTime('UTC')"]], rows: [["a", 1.5, "2026-01-01T00:00:00Z"]], steps: [] };
  const stage = (where: string) => (sql: string) => `SELECT _chdf_1.\`_chdf_a0\` AS \`0\`, _chdf_1.\`_chdf_a1\` AS \`n\`, _chdf_1.\`_chdf_a2\` AS \`d\` FROM (${sql.replace(/AS `0`, (.*) AS `n`, (.*) AS `d` FROM/, "AS `_chdf_a0`, $1 AS `_chdf_a1`, $2 AS `_chdf_a2` FROM")}) AS _chdf_1 WHERE ${where}`;
  const before = lab.limited.get("#162") ?? 0;
  // A filter on the time: with the analyzer off, error 59 names DateTime, not the String of column 0.
  assert.equal(lab.check(c, stage("_chdf_1.`_chdf_a2`")).kind, "disagree", "an error 59 for another column's type");
  // A bug that drops every row with a constant filter: with the analyzer off error 59 names String, column 0's type, and with it on the
  // statement gives no row where the reference has one.
  assert.equal(lab.check(c, stage("(1 = 0)")).kind, "disagree", "a statement that is also wrong with the analyzer on");
  assert.equal(lab.limited.get("#162") ?? 0, before, "neither is let through");
});

test("S13 [property]: a decimal sum past its type is exact or the query fails with the server's overflow error, and the comparison holds a server that answers to the exact answer", () => {
  // Hostile seed 2908: the sum leaves 128 bits, and the comparison over it is a range no number is in, so the server answers false
  // without computing the sum. That is the exact answer, which S13 allows as it allows the error.
  const folded: Case = { table: "s13_folded", columns: [["x", "Decimal(38, 10)"]], rows: [[MAX38], [MAX38]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["s", { x: "call", method: "sum", on: { x: "col", name: "x" }, args: [] }]] }, { verb: "assign", exprs: [["t", { x: "call", method: "between", on: { x: "col", name: "s" }, args: [{ v: 7 }, { v: 0 }] }]] }, { verb: "select", names: ["t"] }] };
  assert.equal(reference(folded).failure?.code, 407);
  assert.equal(compare([{ t: "false" }], reference(folded, undefined, true)), undefined);
  assert.equal(lab.check(folded).kind, "agree");
  // Where the sum past the type is itself the output, no row the server gives can be it: a server that answered would disagree.
  const selected: Case = { table: "s13_selected", ...decimalSum(MAX38, MAX38) };
  assert.equal(lab.check(selected).kind, "agree", "it fails with 407");
  const answered = lab.check(selected, () => "SELECT toDecimal128(1, 10) AS m");
  assert.equal(answered.kind, "disagree");
  // The exact answer can reach what the failing run never reached: two groups that both overflow, then a limit with no sort, whose row is
  // arbitrary. The failing run is decided, the exact one open, so the generator draws such a case again rather than compare it.
  const reaching: Case = { table: "s13_open", columns: [["k", "Int8"], ["x", "Decimal(38, 10)"]], rows: [[1, MAX38], [1, MAX38], [2, MAX38], [2, MAX38]], steps: [{ verb: "agg", keys: ["k"], dropNull: false, measures: [["s", { x: "call", method: "sum", on: { x: "col", name: "x" }, args: [] }]] }, { verb: "limit", n: 1, offset: 0 }] };
  assert.deepEqual([reference(reaching).failure?.code, reference(reaching).unspecified, reference(reaching).indeterminate], [407, [], []]);
  assert.deepEqual(reference(reaching, undefined, true).indeterminate, ["limit-arbitrary"]);
  assert.equal(accepts(reaching), false);
});

test("what is known to disagree still does, exactly as pinned, and agrees on a server from the version an entry says it is gone", () => {
  const version = lab.engine.version();
  for (const known of KNOWN) {
    assert.ok(known.avoid(known.case), `${known.id}: the generator does not avoid its own case`);
    const verdict = lab.check(known.case);
    if (stands(known, version)) assert.match(verdict.kind === "disagree" ? verdict.what : verdict.kind, known.what, `${known.id} (${known.rule}): ${known.title}. If the two now agree, the entry goes, with what the generator avoided for it; if they agree on this server alone (${version}), the entry says from which version (until).`);
    // A server that has mended it is held to that: a case that still disagrees there, or disagrees another way, is a finding.
    else assert.equal(verdict.kind === "disagree" ? verdict.what : verdict.kind, "agree", `${known.id} (${known.rule}): gone from ${known.until!.join(".")} by its entry, and this server is ${version}`);
  }
  // Which servers an entry stands on is by the four numbers of the version, the build included: the embedded engine is 26.11.1.1.
  const pow = KNOWN.find((known) => known.id === "pow-out-of-range")!;
  assert.deepEqual(["26.8.49.6", "26.10.15.10", "26.11.1.1", "26.11.1.2941", "26.11.1.2942", "26.11.4.11", "27.1.1.1"].map((v) => stands(pow, v)), [true, true, true, true, false, false, false]);
  assert.equal(stands({}, "99.1.1.1"), true);
  assert.deepEqual(KNOWN.map((known) => known.id), [...new Set(KNOWN.map((known) => known.id))]);
  // Wide-integer quantile/median (Int128/UInt128/Int256/UInt256, neg/widen of UInt64, empty, distinct past 2^53) now agrees (#109, decisions/0091).
  for (const type of ["Int128", "UInt128", "Int256", "UInt256"] as const) {
    assert.equal(lab.check({ table: `q_wide_empty_${type}`, columns: [["a", type]], rows: [], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "median", on: { x: "col", name: "a" }, args: [] }]] }] }).kind, "agree");
    assert.equal(lab.check({ table: `q_wide_vals_${type}`, columns: [["a", type]], rows: [[0n], [1152921504606846976n], [1152921504606846977n]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "median", on: { x: "col", name: "a" }, args: [] }], ["md", { x: "call", method: "distinct", on: { x: "call", method: "median", on: { x: "col", name: "a" }, args: [] }, args: [] }]] }] }).kind, "agree");
  }
  const quantileOf = (on: X): Case => ({ table: "q_wide_derived", columns: [["a", "UInt64"], ["b", "Int32"]], rows: [[1n, 2], [5n, 3]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["q", { x: "call", method: "quantile", on, args: [{ v: 0.5 }] }], ["n", { x: "call", method: "sum", on: { x: "call", method: "neg", on: { x: "col", name: "b" }, args: [] }, args: [] }]] }] });
  assert.equal(lab.check(quantileOf({ x: "col", name: "a" })).kind, "agree");
  assert.equal(lab.check(quantileOf({ x: "call", method: "neg", on: { x: "col", name: "a" }, args: [] })).kind, "agree");
  assert.equal(lab.check(quantileOf({ x: "call", method: "widen", on: { x: "col", name: "a" }, args: [] })).kind, "agree");
  // sortBy(a).limit(3).filter(p) repeats ORDER BY on the outer stage so SQL guarantees §5.2's order preservation (#109, decisions/0091).
  const orderedFilter: Case = {
    table: "sort_limit_filter",
    columns: [["a", "Int32"], ["b", "Int32"]],
    rows: [[4, 1], [1, 1], [3, 0], [2, 1]],
    steps: [
      { verb: "sortBy", keys: [{ by: { x: "col", name: "a" }, dir: "asc", nulls: "last" }] },
      { verb: "limit", n: 3, offset: 0 },
      { verb: "filter", predicates: [{ x: "call", method: "eq", on: { x: "col", name: "b" }, args: [{ v: 1 }] }] },
    ],
  };
  assert.equal(lab.check(orderedFilter).kind, "agree");
  const outerSql = frameOf(orderedFilter).sql().sql;
  assert.match(outerSql, /LIMIT 3\) AS _chdf_\d+ WHERE .* ORDER BY _chdf_\d+\.`_chdf_a\d+` ASC NULLS LAST$/);
});

// ---- what the spec leaves open -----------------------------------------------------------------------

const on = (name: string) => ({ x: "col", name }) as const;
const one = (method: string, column: string, ...args: Case["rows"][number]) => ({ x: "call", method, on: on(column), args: args.map((v) => ({ v: v! })) }) as const;
const measured = (method: string, column: string): Case["steps"] => [{ verb: "agg", keys: null, dropNull: false, measures: [["m", one(method, column)]] }];

/** The smallest case of each thing the interpreter names and the generator draws again. A list entry with no case, or a case that is no longer named, fails. */
const OPEN: Readonly<Record<keyof typeof UNSPECIFIED | keyof typeof INDETERMINATE, Omit<Case, "table">>> = {
  "limit-arbitrary": { columns: [["a", "Int32"]], rows: [[1], [2]], steps: [{ verb: "limit", n: 1, offset: 0 }] },
  "float-sum-order": { columns: [["a", "Float64"]], rows: [[0.1], [0.2], [0.3]], steps: measured("sum", "a") },
  "float-statistic-range": { columns: [["a", "Float64"]], rows: [[1e308], [-1e308]], steps: measured("var", "a") },
  // The largest Int256 times 1.5 is past 256 bits, and an operand of 256 bits has nothing above it.
  "decimal-past-256": { columns: [["a", "Int256"], ["d", "Decimal(9, 2)"]], rows: [[2n ** 255n - 1n, "1.5"]], steps: [{ verb: "selectAs", exprs: [["m", { x: "call", method: "mul", on: on("a"), args: [on("d")] }]] }] },
  // 1e300 over 1001 is a whole number of 297 digits: its product with 1001 is not exact, and the remainder is what that lost.
  "float-mod-range": { columns: [["a", "Float64"]], rows: [[1e300]], steps: [{ verb: "selectAs", exprs: [["m", one("mod", "a", 1001)]] }] },
  // The variance of 1 and 2 is 0.5 as far as a server's last digits go, and how many halves are in it is a step exactly there.
  "float-statistic-step": { columns: [["a", "Float64"]], rows: [[1], [2]], steps: [...measured("var", "a"), { verb: "assign", exprs: [["w", one("floordiv", "m", 0.5)]] }] },
  // Two rows of one place in the order, with two values: the first is either.
  "order-ties": { columns: [["a", "Int32"], ["k", "Int32"]], rows: [[1, 1], [2, 1]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "first", on: on("a"), args: [{ o: { orderBy: "k" } }] }]] }] },
  // Nothing is left of the left side, and the condition overflows on the right side's one row, which meets nothing (#224).
  "join-removed-row-fails": { columns: [["k", "Int8"], ["d", "Int128"], ["q", "Decimal(38, 10)"]], rows: [[1, -(2n ** 127n), "1.50"]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "eq", on: on("k"), args: [{ v: 2 }] }] }, { verb: "join", how: "inner", on: ["k"], right: [], where: [{ x: "call", method: "le", on: { x: "call", method: "sub", on: on("d"), args: [on("q")] }, args: [{ v: "3" }] }], nullsEqual: false, expect: "m:m", suffix: "_right" }] },
  // An infinity thirty years before the last row, at a halflife of a second: its weight is 2^-946080000.
  "ewm-underflow": { columns: [["a", "Float64"], ["d", "DateTime('UTC')"]], rows: [[Infinity, "1970-01-01T00:00:00Z"], [1, "2000-01-01T00:00:00Z"]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "ewm", on: on("a"), args: [{ o: { halflife: "1s", orderBy: "d" } }] }]] }] },
  // A Date shifted below 1970-01-01 leaves the 16-bit range of Date (1970-2149), where the server wraps or clamps (§17).
  "time-out-of-range": { columns: [["d", "Date"]], rows: [["1970-01-01"]], steps: [{ verb: "selectAs", exprs: [["m", { x: "call", method: "minus", on: on("d"), args: [{ v: "1d" }] }]] }] },
};

test("what the spec leaves open is named, case by case, and nothing else is: every entry of the lists has a smallest case, and each plain neighbour of one is decided", () => {
  assert.deepEqual(Object.keys(OPEN).sort(), [...Object.keys(UNSPECIFIED), ...Object.keys(INDETERMINATE)].sort());
  for (const [id, c] of Object.entries(OPEN)) {
    const answer = reference({ table: "open", ...c });
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [id], id);
    assert.ok(!accepts({ table: "open", ...c }), `${id}: the generator would draw it`);
  }
  // The same plans over plain values are decided.
  const plain: Case[] = [
    { table: "open", columns: [["a", "Float64"]], rows: [[1.5], [0.5], [1.5]], steps: [{ verb: "sortBy", keys: [{ by: "a" }] }, { verb: "limit", n: 1, offset: 0 }, { verb: "distinct" }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[0.5], [0.25], [3]], steps: measured("sum", "a") },
    { table: "open", columns: [["a", "Int64"]], rows: [[9223372036854775807n], [-1n]], steps: measured("mean", "a") },
    { table: "open", columns: [["a", "Int32"]], rows: [[1], [1]], steps: [{ verb: "limit", n: 1, offset: 0 }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[1e150], [-1e150]], steps: measured("var", "a") },
    { table: "open", columns: [["a", "Int256"], ["d", "Decimal(9, 2)"]], rows: [[10n ** 70n, "1.5"]], steps: [{ verb: "selectAs", exprs: [["m", { x: "call", method: "mul", on: on("a"), args: [on("d")] }]] }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[1e15]], steps: [{ verb: "selectAs", exprs: [["m", one("mod", "a", 1001)]] }] },
    // The whole part of a mean, which is no statistic of decision 0041, and a statistic compared, which is no step of its quotient.
    { table: "open", columns: [["a", "Float64"]], rows: [[1], [2]], steps: [...measured("mean", "a"), { verb: "assign", exprs: [["w", one("floordiv", "m", 0.5)]] }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[1], [2]], steps: [...measured("var", "a"), { verb: "assign", exprs: [["w", one("add", "m", 0.5)]] }] },
    // The same join, its condition over a value that does not overflow; and over the one that does, where the row is one the join keeps.
    { table: "open", columns: [["k", "Int8"], ["d", "Int128"], ["q", "Decimal(38, 10)"]], rows: [[1, 7n, "1.50"]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "eq", on: on("k"), args: [{ v: 2 }] }] }, { verb: "join", how: "inner", on: ["k"], right: [], where: [{ x: "call", method: "le", on: { x: "call", method: "sub", on: on("d"), args: [on("q")] }, args: [{ v: "3" }] }], nullsEqual: false, expect: "m:m", suffix: "_right" }] },
    // Rows that tie with one value, or that tie where it does not matter; and an infinity whose weight a Float64 holds.
    { table: "open", columns: [["a", "Int32"], ["k", "Int32"]], rows: [[1, 1], [1, 1], [2, 2]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "first", on: on("a"), args: [{ o: { orderBy: "k" } }] }]] }] },
    { table: "open", columns: [["a", "Int32"], ["k", "Int32"]], rows: [[1, 1], [2, 1], [3, 2]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "last", on: on("a"), args: [{ o: { orderBy: "k" } }] }]] }] },
    { table: "open", columns: [["a", "Float64"], ["d", "DateTime('UTC')"]], rows: [[Infinity, "2000-01-01T00:00:00Z"], [1, "2000-01-01T00:16:40Z"]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "ewm", on: on("a"), args: [{ o: { halflife: "1s", orderBy: "d" } }] }]] }] },
    { table: "open", columns: [["d", "Date"]], rows: [["1970-01-02"]], steps: [{ verb: "selectAs", exprs: [["m", { x: "call", method: "minus", on: on("d"), args: [{ v: "1d" }] }]] }] },
  ];
  for (const c of plain) assert.deepEqual([...reference(c).unspecified, ...reference(c).indeterminate], [], show(c.steps));
});

test("a statistic the range of a Float64 decides is named for each way that happens, and its neighbours are decided (decision 0041): a spread too small to square, an infinity among the pairs of a covariance, and co-moments whose product alone passes the largest double", () => {
  const paired = (method: string, a: string, b: string, options?: Record<string, number>): Case["steps"] => [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method, on: on(a), args: [on(b), ...(options ? [{ o: options }] : [])] }]] }];
  const pairs = (rows: Case["rows"], steps: Case["steps"]): Case => ({ table: "open", columns: [["a", "Float64"], ["b", "Float64"]], rows, steps });
  const named: Case[] = [
    // The deviation of a, 2.5e-324, has no square a Float64 holds: a server's variance of it is 0 and its covariance is not.
    pairs([[0, -2.25], [5e-324, -7.75]], paired("corr", "a", "b")),
    // A square of 2.5e-301 is among the subnormal doubles, which keep fewer digits the smaller they are.
    pairs([[0, 1], [1e-150, 2]], measured("var", "a")),
    // An infinity among several pairs of a covariance: NaN or an infinity by the order of the rows (experiment E19, infinity.ts).
    pairs([[3, 3], [1.5, Infinity], [2, 7]], paired("cov", "a", "b", { ddof: 1 })),
    pairs([[3, 3], [1.5, Infinity]], paired("cov", "a", "b", { ddof: 0 })),
  ];
  for (const c of named) {
    assert.deepEqual([...reference(c).unspecified, ...reference(c).indeterminate], ["float-statistic-range"], show(c));
    assert.ok(!accepts(c), `the generator would draw ${show(c)}`);
  }
  const decided: (readonly [Case, number])[] = [
    // One pair is (x − x)(y − y), which is NaN for an infinity in any order; corr and var are NaN wherever an infinity is.
    [pairs([[1.5, Infinity]], paired("cov", "a", "b", { ddof: 0 })), NaN],
    [pairs([[3, 3], [1.5, Infinity]], paired("corr", "a", "b")), NaN],
    [pairs([[3, 3], [1.5, Infinity]], measured("var", "b")), NaN],
    // A NaN among the values is NaN whatever else is there (S3).
    [pairs([[3, NaN], [1.5, Infinity]], paired("cov", "a", "b", { ddof: 1 })), NaN],
    // A spread a Float64 does square: two points, the one falling as the other rises.
    [pairs([[0, -2.25], [1e-140, -7.75]], paired("corr", "a", "b")), -1],
    // Each co-moment is 2^512 and their product 2^1024, past the largest double, where the correlation of a column with itself is 1.
    [{ table: "open", columns: [["a", "Int256"]], rows: [[0n], [0n], [-(2n ** 255n)], [-(2n ** 255n)]], steps: paired("corr", "a", "a") }, 1],
  ];
  for (const [c, m] of decided) {
    const answer = reference(c);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [], show(c));
    assert.ok(Object.is(answer.rows[0]![0], m), `${show(c)}: the reference gives ${String(answer.rows[0]![0])}`);
  }
});

const listed = (column: string, list: readonly number[]): Case["steps"] => [{ verb: "selectAs", exprs: [["b", { x: "call", method: "isIn", on: on(column), args: [{ v: list }] }]] }];

/**
 * The smallest case of each row of issue #110 that is a rule for a result (decision 0036), as it was pinned while the
 * row was open. Each is decided now: the interpreter gives the pinned rows, the server agrees, and the generator draws it.
 * The rows that are refusals left for the plan-compile negatives of test/bind.test.ts, with their code.
 */
/** A decimal of 38 digits at scale 10: its largest value, and the two raw sums either side of what 128 bits hold. */
const MAX38 = "9999999999999999999999999999.9999999999";
const decimalSum = (...rows: string[]): Omit<Case, "table"> => ({ columns: [["a", "Decimal(38, 10)"]], rows: rows.map((row) => [row]), steps: measured("sum", "a") });

/** `rows` null: the query fails, with the server's error 407 (S13). */
const RULED: Readonly<Record<string, readonly [rule: string, c: Omit<Case, "table">, rows: readonly Record<string, string | null>[] | null]>> = {
  "nan-order": ["S2", { columns: [["a", "Float64"]], rows: [[NaN], [1]], steps: [{ verb: "sortBy", keys: [{ by: "a" }] }] }, [{ a: "1" }, { a: "nan" }]],
  "nan-order, nulls first": ["S2", { columns: [["a", "Nullable(Float64)"]], rows: [[1], [null], [NaN]], steps: [{ verb: "sortBy", keys: [{ by: "a", dir: "desc", nulls: "first" }] }] }, [{ a: null }, { a: "nan" }, { a: "1" }]],
  "nan-order, min and max": ["S3", { columns: [["a", "Float64"]], rows: [[NaN], [1], [3]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["lo", one("min", "a")], ["hi", one("max", "a")], ["m", one("median", "a")], ["s", one("sum", "a")]] }] }, [{ lo: "1", hi: "3", m: "2", s: "nan" }]],
  "float-identity": ["S5", { columns: [["a", "Float64"]], rows: [[-0], [0]], steps: [{ verb: "distinct" }] }, [{ a: "0" }]],
  "float-identity, nunique": ["S5", { columns: [["a", "Float64"]], rows: [[-0], [0], [NaN], [NaN]], steps: measured("nunique", "a") }, [{ m: "2" }]],
  "signed-zero": ["S3", { columns: [["a", "Float64"]], rows: [[-0], [0]], steps: measured("max", "a") }, [{ m: "-0" }]],
  "enum-order": ["S2", { columns: [["a", "Enum8('open' = 1, 'paid' = 2, 'it\\'s' = 3)"]], rows: [["paid"], ["open"]], steps: [{ verb: "sortBy", keys: [{ by: "a" }] }] }, [{ a: "open" }, { a: "paid" }]],
  "opaque-order": ["S2", { columns: [["a", "UUID"]], rows: [["00000000-0000-0002-0000-000000000001"], ["00000000-0000-0001-0000-000000000002"], ["61f0c404-5cb3-11e7-907b-a6006ad3dba0"]], steps: [{ verb: "sortBy", keys: [{ by: "a" }] }] }, [{ a: "00000000-0000-0002-0000-000000000001" }, { a: "00000000-0000-0001-0000-000000000002" }, { a: "61f0c404-5cb3-11e7-907b-a6006ad3dba0" }]],
  "opaque-order, addresses": ["S2", { columns: [["a", "IPv6"]], rows: [["2001:db8::1"], ["::ffff:1.2.3.4"], ["::1"]], steps: [{ verb: "sortBy", keys: [{ by: "a", dir: "desc" }] }] }, [{ a: "2001:db8::1" }, { a: "::ffff:1.2.3.4" }, { a: "::1" }]],
  "in-null-empty": ["S27", { columns: [["a", "Nullable(Int32)"]], rows: [[null]], steps: listed("a", []) }, [{ b: "false" }]],
  "in-null-empty, bound": ["S27", { columns: [["a", "Nullable(Int32)"]], rows: [[null], [1]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "not", on: { x: "call", method: "isIn", on: on("a"), args: [{ p: "l", optional: false }] }, args: [] }] }, { verb: "bind", values: { l: [] } }] }, [{ a: null }, { a: "1" }]],
  "mean-overflow": ["S14", { columns: [["a", "Int64"]], rows: [[9223372036854775807n], [9223372036854775807n]], steps: measured("mean", "a") }, [{ m: "9223372036854775807" }]],
  "zero-in": ["S27", { columns: [["a", "Float64"]], rows: [[0]], steps: listed("a", [-0]) }, [{ b: "true" }]],
  "zero-in, bound": ["S27", { columns: [["a", "Float64"]], rows: [[-0], [1]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "isIn", on: on("a"), args: [{ p: "l", optional: false }] }] }, { verb: "bind", values: { l: [0] } }] }, [{ a: "-0" }]],
  "NaN as text": ["S27", { columns: [["s", "String"]], rows: [["NaN"], ["a"]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "eq", on: on("s"), args: [{ v: "NaN" }] }] }] }, [{ s: "NaN" }]],
  "decimal-overflow": ["S13", decimalSum(MAX38, MAX38), null],
  "decimal-overflow, 39 digits within 128 bits": ["S13", decimalSum(MAX38, "1"), [{ m: "10000000000000000000000000000.9999999999" }]],
  "decimal-overflow, the last raw sum 128 bits hold": ["S13", decimalSum(MAX38, "7014118346046923173168730371.5884105728"), [{ m: "17014118346046923173168730371.5884105727" }]],
  "decimal-overflow, one raw unit past it": ["S13", decimalSum(MAX38, "7014118346046923173168730371.5884105729"), null],
  "decimal-overflow, the least raw sum 128 bits hold": ["S13", decimalSum(`-${MAX38}`, "-7014118346046923173168730371.5884105729"), [{ m: "-17014118346046923173168730371.5884105728" }]],
};

test("the smallest case of each result that issue #110 found open is decided (decision 0036): the interpreter gives its pinned rows, the server agrees, and the generator draws it", () => {
  for (const [id, [rule, c, rows]] of Object.entries(RULED)) {
    const one = { table: `ruled_${Object.keys(RULED).indexOf(id)}`, ...c };
    const answer = reference(one);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [], id);
    if (rows === null) assert.deepEqual(answer.failure?.code, 407, `${id} (${rule}): the reference says the query fails`);
    else assert.equal(compare(rows as Record<string, string | null>[], answer), undefined, `${id} (${rule}): the pinned rows`);
    assert.equal(lab.check(one).kind, "agree", `${id} (${rule}): the server`);
    assert.ok(accepts(one), `${id}: the generator would not draw it`);
  }
  // A plan no builder makes, a string ordered against an Enum, the interpreter refuses as the compiler does (S2).
  const forged = { irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [["b", { kind: "bin", op: "LT", lhs: { kind: "col", name: "s" }, rhs: { kind: "col", name: "e" } }]], source: { kind: "scan", database: "ref", table: "forged", final: false } } } as unknown as Plan;
  assert.throws(() => interpret(forged, new Map([["ref.forged", { columns: [{ name: "s", type: "String" }, { name: "e", type: "Enum8('b' = 1, 'a' = 2)" }], rows: [["b", "a"]] }]])), /String ordered against Enum8/);
  // Either zero from a reduction is the same result, and nowhere else: a -0 that is selected is still not 0.
  const reduced = reference({ table: "ruled_zero", columns: [["a", "Float64"]], rows: [[-0], [0]], steps: measured("max", "a") });
  assert.equal(compare([{ m: "0" }], reduced), undefined);
  const kept = reference({ table: "ruled_zero", columns: [["a", "Float64"]], rows: [[-0]], steps: [] });
  assert.match(compare([{ a: "0" }], kept) ?? "", /the reference has the row \("-0"\)/);
});

// ---- the fixtures -----------------------------------------------------------------------------------

/** A row of the dogfood fixture, which is JSON as the engine is loaded with it, as canonical text. */
function fixtureTable(columns: Readonly<Record<string, { readonly text: string }>>, rows: readonly object[]): Table {
  const types = Object.entries(columns).map(([name, type]) => ({ name, type: type.text, ty: parseType(type.text) }));
  const cell = (value: unknown, kind: string): string | null =>
    value === null || value === undefined ? null : kind === "array" ? JSON.stringify(value) : kind === "float" && Object.is(value, -0) ? "-0" : String(value);
  return { columns: types.map(({ name, type }) => ({ name, type })), rows: rows.map((row) => types.map(({ name, ty }) => cell((row as Record<string, unknown>)[name], ty.kind))) };
}

/** The answer pinned in a golden file: the rows after "on the fixture". */
function pinnedRows(id: string): Record<string, string | null>[] | undefined {
  const text = readFileSync(new URL(`../dogfood/golden/${id}.sql`, import.meta.url), "utf8");
  const at = text.indexOf("-- on the fixture:\n");
  if (at < 0) return undefined;
  const [header = "", ...lines] = text.slice(at).split("\n").slice(1).filter((line) => line.startsWith("--   ")).map((line) => line.slice(5));
  if (header === "(no rows)") return [];
  const names = header.split("\t");
  return lines.map((line) => Object.fromEntries(line.split("\t").map((value, i) => [names[i]!, value === "\\N" ? null : value])));
}

test("the interpreter agrees with the server on the dogfood fixture: every question that answers, against its pinned answer", () => {
  const tables = new Map(Object.entries(dogfoodSpec).map(([name, columns]) => [`${DOGFOOD}.${name}`, fixtureTable(columns, fixture[name as keyof typeof fixture])]));
  /** The questions whose answer rests on something the spec leaves open, and on what. */
  const open: Record<string, string[]> = {};
  let answered = 0;
  /** The questions that call a server function, which only the server can evaluate (§5.5): the engine answers them alone. */
  const server = new Set<string>();
  for (const question of questions) {
    const pinned = pinnedRows(question.id);
    if (!pinned) continue;
    const plan = JSON.parse(JSON.stringify(question.frame().toIR())) as Plan;
    if (/"kind":"(call|aggCall|raw)"/.test(JSON.stringify(plan))) {
      server.add(question.id);
      continue;
    }
    // As of the fixture's now, which the report gives every question (§11.3).
    const answer = interpret(plan, tables, new Map(), undefined, false, BigInt(Date.parse(NOW)) * 1_000_000n);
    assert.equal(compare(pinned, answer), undefined, question.id);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], open[question.id] ?? [], question.id);
    answered++;
  }
  assert.deepEqual([...server], ["opened-weeks"]);
  assert.equal(answered + server.size, questions.filter((q) => pinnedRows(q.id)).length);
  assert.ok(answered >= 13, `${answered} questions answer`);
});

/** test/fixture.ts, restated as data. The first frame below holds it to the table the engine was loaded with. */
const TRADES: Table = {
  columns: [["symbol", "LowCardinality(String)"], ["side", "Enum8('BUY' = 1, 'SELL' = 2)"], ["ts", "DateTime64(3, 'UTC')"], ["price", "Float64"], ["qty", "UInt32"], ["fee", "Nullable(Float64)"], ["venue", "Nullable(String)"]].map(([name, type]) => ({ name: name!, type: type! })),
  rows: [
    ["SPY", "BUY", "1791210600000", "10", "5", null, "NYSE"],
    ["SPY", "SELL", "1791210660000", "20", "1", "0.5", "ARCA"],
    ["QQQ", "BUY", "1791210720000", "30", "2", null, null],
    ["QQQ", "BUY", "1791210780500", "40", "3", "0.25", null],
  ],
};

/** The second table of test/fixture.ts, restated the same way. */
const WIDE: Table = {
  columns: [["k", "UInt8"], ["u64", "UInt64"], ["u64n", "Nullable(UInt64)"], ["u128", "UInt128"], ["u128n", "Nullable(UInt128)"], ["i128", "Int128"], ["u256", "UInt256"], ["i256n", "Nullable(Int256)"], ["f32", "Float32"], ["f64", "Float64"], ["f64n", "Nullable(Float64)"], ["e", "UInt128"], ["e_n", "Nullable(Int256)"]].map(([name, type]) => ({ name: name!, type: type! })),
  rows: [
    ["1", String(2n ** 64n - 1n), String(2n ** 63n), String(2n ** 128n - 1n), String(2n ** 127n), String(2n ** 100n), String(2n ** 200n), "-3", "0.5", "2.5", "1.5", "3", "2"],
    ["2", "0", null, "1", null, "-7", "10", null, "-2", "0.25", null, "2", null],
  ],
};

type Pinned = Record<string, string | null>[];
const n = (value: number): Pinned => [{ n: String(value) }];
const ranged = (from: string, to: string) => trades.filter((r) => r.ts.inRange(from, to)).agg(() => ({ n: count() }));
const bound = trades.filter((r) => [r.side.eq(param("side")), r.symbol.isIn(param.optional("symbols")), r.qty.between(param.optional("lo"), param.optional("hi"))]).agg(() => ({ n: count() }));
const most = lit(9223372036854775807n, t.Int64);

/** The frames of test/engine.test.ts, each with the answer that file pins, and what it binds. */
const FRAMES: readonly (readonly [name: string, frame: { toIR(): unknown; sql(): unknown }, pinned: Pinned | null, bind?: Record<string, BindValue>])[] = [
  ["the table itself", trades, null],
  [
    "filter, group and reduce",
    trades.groupBy("symbol").agg((r) => ({ n: count(), volume: r.qty.sum(), mean_px: r.price.mean(), fees: r.fee.sum(), with_fee: r.fee.count(), vwap: r.price.mul(r.qty).sum().div(r.qty.sum()) })).sortBy("symbol"),
    [
      { symbol: "QQQ", n: "2", volume: "5", mean_px: "35", fees: "0.25", with_fee: "1", vwap: "36" },
      { symbol: "SPY", n: "2", volume: "6", mean_px: "15", fees: "0.5", with_fee: "1", vwap: "11.666666666666666" },
    ],
  ],
  [
    "S4: no rows",
    trades.filter((r) => r.qty.gt(1000)).agg((r) => ({ n: count(), nf: r.fee.count(), u: r.qty.nunique(), s: r.qty.sum(), fs: r.fee.sum(), mean: r.price.mean(), lo: r.qty.min(), hi: r.price.max(), q: r.price.quantile(0.5) })),
    [{ n: "0", nf: "0", u: "0", s: "0", fs: "0", mean: null, lo: null, hi: null, q: null }],
  ],
  [
    "S3, S11: NULLs, rows and quantiles",
    trades.agg((r) => ({ rows: count(), fees: r.fee.count(), venues: r.venue.nunique(), median_px: r.price.median(), median_qty: r.qty.quantile(0.5), buys: count().where(r.side.is.BUY), buy_qty: r.qty.sum().where(r.side.is.BUY) })),
    [{ rows: "4", fees: "2", venues: "2", median_px: "25", median_qty: "2.5", buys: "3", buy_qty: "10" }],
  ],
  ["S14: true division", trades.agg((r) => ({ per_row: r.qty.sum().div(count()) })), [{ per_row: "2.75" }]],
  [
    "S14: neg, abs, widen and pow",
    trades.select((r) => ({ qty: r.qty, neg: r.qty.neg(), off: r.qty.sub(3).abs(), wide: r.qty.widen(), square: r.qty.pow(2), root: r.price.pow(0.5), cube: r.qty.pow(r.qty.widen()), fee: r.fee.neg().abs() })).sortBy("qty"),
    [
      { qty: "1", neg: "-1", off: "2", wide: "1", square: "1", root: "4.47213595499958", cube: "1", fee: "0.5" },
      { qty: "2", neg: "-2", off: "1", wide: "2", square: "4", root: "5.477225575051661", cube: "4", fee: null },
      { qty: "3", neg: "-3", off: "0", wide: "3", square: "9", root: "6.324555320336759", cube: "27", fee: "0.25" },
      { qty: "5", neg: "-5", off: "2", wide: "5", square: "25", root: "3.1622776601683795", cube: "3125", fee: null },
    ],
  ],
  [
    "S14: the end of Int64",
    trades.filter((r) => r.qty.eq(5)).select(() => ({ wrapped: most.add(1), widened: most.widen().add(lit(1, t.Int64)), least: lit(-128, t.Int8).abs() })),
    [{ wrapped: "-9223372036854775808", widened: "9223372036854775808", least: "128" }],
  ],
  ["the wide table itself", wide.sortBy("k"), null],
  [
    "S14: neg of UInt64 and UInt128 (decisions/0026)",
    wide.select((r) => ({ k: r.k, u64: r.u64.neg(), u64n: r.u64n.neg(), u128: r.u128.neg(), u128n: r.u128n.neg() })).sortBy("k"),
    [
      { k: "1", u64: "-18446744073709551615", u64n: "-9223372036854775808", u128: "-340282366920938463463374607431768211455", u128n: "-170141183460469231731687303715884105728" },
      { k: "2", u64: "0", u64n: null, u128: "-1", u128n: null },
    ],
  ],
  [
    "S14, S24: a wide integer beside a float (decisions/0026)",
    wide.select((r) => ({ k: r.k, add: r.i128.add(r.f64), sub: r.u128.sub(r.f64), mul: r.f32.mul(r.u256), nulls: r.i256n.sub(r.f64n), literal: r.f64.add(lit(2n ** 100n, t.Int128)) })).sortBy("k"),
    [
      { k: "1", add: "1.2676506002282294e30", sub: "3.402823669209385e38", mul: "8.034690221294951e59", nulls: "-4.5", literal: "1.2676506002282294e30" },
      { k: "2", add: "-6.75", sub: "0.75", mul: "-20", nulls: null, literal: "1.2676506002282294e30" },
    ],
  ],
  [
    "S14: pow of and under a wide integer, and under NULL (decisions/0026)",
    wide.select((r) => ({ k: r.k, base: r.u256.pow(r.f32), exponent: r.f64.pow(r.e), both: r.i128.pow(r.e), number: r.i128.pow(2), nulls: r.f64.pow(r.e_n), narrow: r.f64.pow(r.f64n) })).sortBy("k"),
    [
      { k: "1", base: "1.2676506002282294e30", exponent: "15.625", both: "2.037035976334486e90", number: "1.6069380442589903e60", nulls: "6.25", narrow: "3.952847075210474" },
      { k: "2", base: "0.01", exponent: "0.0625", both: "49", number: "49", nulls: null, narrow: null },
    ],
  ],
  ["§10: a reassigned column", trades.filter((r) => r.price.gt(15)).assign((r) => ({ price: r.price.mul(2) })).select("price").sortBy("price"), [{ price: "40" }, { price: "60" }, { price: "80" }]],
  ["§10: a reduced column", trades.agg((r) => ({ qty: r.qty.sum(), px: r.price.mul(r.qty).sum().div(r.qty.sum()) })), [{ qty: "11", px: "22.727272727272727" }]],
  ["S2: NULLs last, ascending", trades.select("venue").sortBy({ by: "venue", dir: "asc" }), [{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }, { venue: null }]],
  ["S2: NULLs last, descending", trades.select("venue").sortBy({ by: "venue", dir: "desc" }), [{ venue: "NYSE" }, { venue: "ARCA" }, { venue: null }, { venue: null }]],
  ["S5: NULL is a key", trades.groupBy("venue", { dropNull: false }).agg(() => ({ n: count() })).sortBy("venue"), [{ venue: "ARCA", n: "1" }, { venue: "NYSE", n: "1" }, { venue: null, n: "2" }]],
  ["S5: dropNull", trades.groupBy("venue", { dropNull: true }).agg(() => ({ n: count() })).sortBy("venue"), [{ venue: "ARCA", n: "1" }, { venue: "NYSE", n: "1" }]],
  ["S15: a half-open range", ranged("2026-10-05T14:31:00Z", "2026-10-05T14:33:00.500Z"), n(2)],
  ["S15: one tick more", ranged("2026-10-05T14:31:00Z", "2026-10-05T14:33:00.501Z"), n(3)],
  ["S15: another zone", ranged("2026-10-05T16:31:00+02:00", "2026-10-05T14:31:00.001Z"), n(1)],
  ["S26: all omitted", bound, n(3), { side: "BUY", symbols: undefined, lo: undefined, hi: undefined }],
  ["S26: a list", bound, n(2), { side: "BUY", symbols: ["QQQ"], lo: undefined, hi: undefined }],
  ["S26: one bound of a range", bound, n(2), { side: "BUY", symbols: ["QQQ", "SPY"], lo: 3, hi: undefined }],
  ["S26: both bounds", bound, n(2), { side: "BUY", symbols: undefined, lo: 2, hi: 3 }],
  ["§4.4: valueCounts", trades.valueCounts("symbol"), [{ value: "QQQ", count: "2" }, { value: "SPY", count: "2" }]],
  ["§4.4: valueCounts of an Enum", trades.valueCounts("side"), [{ value: "BUY", count: "3" }, { value: "SELL", count: "1" }]],
  ["§4.4: distinctValues", trades.distinctValues("venue"), [{ value: "ARCA" }, { value: "NYSE" }, { value: null }]],
  ["§4.4: distinctValues, dropNull", trades.distinctValues("venue", { dropNull: true }), [{ value: "ARCA" }, { value: "NYSE" }]],
];

test("the interpreter agrees with the server on the engine fixture: the frames of test/engine.test.ts, against the server and against their pinned answers", () => {
  const tables = new Map([[`${FIXTURE}.trades`, TRADES], [`${FIXTURE}.wide`, WIDE]]);
  for (const [name, frame, pinned, bind] of FRAMES) {
    const run = bind ? (frame as typeof bound).bind(bind) : (frame as typeof bound);
    const plan = JSON.parse(JSON.stringify(run.toIR())) as Plan;
    const answer = interpret(plan, tables, new Map(Object.entries(bind ?? {})));
    assert.equal(compare(db.run(run), answer), undefined, `${name}: the server`);
    if (pinned) assert.equal(compare(pinned, answer), undefined, `${name}: the pinned answer`);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [], name);
  }
  // The comparison can fail: one cell off, one row short, or the order turned, and it says so.
  const answer = interpret(JSON.parse(JSON.stringify(trades.select("venue").sortBy("venue").toIR())) as Plan, tables);
  assert.equal(compare([{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }, { venue: null }], answer), undefined);
  assert.match(compare([{ venue: "NYSE" }, { venue: "ARCA" }, { venue: null }, { venue: null }], answer) ?? "", /the reference has the row \("ARCA"\) at position 0/);
  assert.match(compare([{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }], answer) ?? "", /3 rows and the reference 4/);
  assert.match(compare([{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }, { venue: "" }], answer) ?? "", /the reference has the row \(NULL\)/);
});

// ---- mutants ------------------------------------------------------------------------------------------

/**
 * Each mutant is found within this many generated cases, and shrunk to a plan of at most this many verbs over at most
 * this many rows. The bound is the per-commit sample: a long run (CHDF_REFERENCE_CASES) searches as far as it goes.
 */
const FOUND_WITHIN = Math.max(250, CASES);
const VERBS_AT_MOST = 3;
const ROWS_AT_MOST = 2;
/**
 * Mutants the search does not find within the per-commit bound, with the case that first shows each. Reported, not
 * removed: a run of that many cases must find it, and a run that finds it sooner fails until this says so.
 */
const FOUND_LATER: Readonly<Record<string, number>> = {
  // The guard of cov and corr counted over one argument shows only where a group has two values of it and fewer than two pairs:
  // the long run finds it (decision 0041).
  "joint-per-leaf": 869,
};

test("a seeded compiler bug is found and shrunk to a minimal plan: every mutant, within a stated number of cases", () => {
  const found: string[] = [];
  const missed: string[] = [];
  const sent = new Map<Case, string>();
  const sqlOf = (c: Case): string => sent.get(c) ?? (sent.set(c, frameOf(c).sql().sql), sent.get(c)!);
  // Whether the run holds every setting a mutant names as harmless, read from the server through the run's profile.
  const holds = (settings: Readonly<Record<string, string>>): boolean =>
    Object.entries(settings).every(([name, value]) => lab.engine.query("SELECT value FROM system.settings WHERE name = {name:String}", { name })[0]?.["value"] === value);
  const harmless: string[] = [];
  // Whether the server is that version or later.
  const version = lab.engine.version().split(".").map(Number);
  const from = (least: readonly number[]): boolean => {
    for (let i = 0; i < least.length; i++) if ((version[i] ?? 0) !== least[i]) return (version[i] ?? 0) > least[i]!;
    return true;
  };
  for (const mutant of MUTANTS) {
    const silent = (mutant.harmlessUnder !== undefined && holds(mutant.harmlessUnder)) || (mutant.harmlessFrom !== undefined && from(mutant.harmlessFrom));
    let hit: { seed: number; c: Case } | undefined;
    for (let seed = 1; seed <= FOUND_WITHIN && !hit; seed++) {
      // The cases without their tails, which are the cases this search ran over before tails were drawn: a tail exists for staging
      // (decision 0039), and one that reduces every row can hide what the chain before it shows, which is not what this measures.
      // Each seed four times: as the generator drew it before decision 0041 added its reductions and decision 0045 its numerics,
      // where every earlier mutant was found; as it draws now; as one reduction of its table by what decision 0041 lowered
      // (`reductionCase`); as one step over a table of numbers by what decision 0045 lowered (`numericCase`); and as a join of its
      // table with itself (`joinCase`, decision 0050).
      for (const c of [sample(seed, { tails: false, reductions: false, numerics: false }, "before"), sample(seed, { tails: false }, "base"), reductionSample(seed), numericSample(seed), joinSample(seed)]) {
        if (!c) continue;
        // A case the mutation does not touch cannot show it, and is not sent.
        if (!hit && mutant.mutate(sqlOf(c)) !== sqlOf(c) && lab.check(c, mutant.mutate).kind === "disagree") {
          // A disagreement the compiler as it is shares is not the mutant: it is a defect, or a case the reference decides wrongly.
          const itself = lab.check(c);
          assert.notEqual(itself.kind, "disagree", `the compiler as it is disagrees at case ${seed}, which the search for ${mutant.id} met: ${itself.kind === "disagree" ? itself.what : ""}\n${show(c)}`);
          hit = { seed, c };
        }
      }
    }
    if (silent) {
      // Under these settings the mutated SQL means what the compiler's does: a disagreement found is not the bug.
      assert.equal(hit, undefined, `${mutant.id} is harmless ${mutant.harmlessFrom ? `from ${mutant.harmlessFrom.join(".")}` : `under ${JSON.stringify(mutant.harmlessUnder)}`}, and the search found it at case ${hit?.seed}`);
      harmless.push(mutant.id);
      continue;
    }
    if (!hit) {
      missed.push(mutant.id);
      continue;
    }
    // Shrunk while the mutant still shows. What is left must be the bug and not something else: the compiler as it is agrees on it.
    let least = shrink(hit.c, fails((x) => lab.check(x, mutant.mutate)), 200);
    if (lab.check(least).kind !== "agree") least = shrink(hit.c, fails((x) => (lab.check(x).kind === "agree" ? lab.check(x, mutant.mutate) : { kind: "agree" })), 200);
    const { verbs, rows } = sizeOf(least);
    found.push(`${mutant.id} (${mutant.rule}): case ${hit.seed}, ${verbs} verbs, ${rows} rows`);
    assert.ok(verbs <= VERBS_AT_MOST && rows <= Math.max(ROWS_AT_MOST, mutant.rows?.least ?? 0), `${mutant.id} (${mutant.bug}) was found at case ${hit.seed} and shrunk only to ${verbs} verbs over ${rows} rows:\n${show(least)}`);
    assert.equal(lab.check(least, mutant.mutate).kind, "disagree", mutant.id);
    assert.equal(lab.check(least).kind, "agree", mutant.id);
  }
  assert.deepEqual(missed, Object.keys(FOUND_LATER).filter((id) => FOUND_LATER[id]! > FOUND_WITHIN), `found: ${found.join("; ")}`);
  assert.ok(MUTANTS.length - missed.length - harmless.length >= 5, "at least five distinct mutants are found");
  assert.ok(new Set(MUTANTS.map((mutant) => mutant.id)).size === MUTANTS.length && Object.keys(FOUND_LATER).every((id) => MUTANTS.some((mutant) => mutant.id === id)));
  if (process.env["CHDF_REFERENCE_REPORT"]) console.log([...found, ...harmless.map((id) => `${id}: harmless under this run, not found as it must not be`)].join("\n"));
});

// ---- laws ------------------------------------------------------------------------------------------------

/** The SQL with every quoted name, every parameter slot and every float type name (the one string literal the compiler writes) taken out. What is left is the compiler's own text. */
function skeleton(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "`" || c === "'") {
      const from = i;
      for (i++; sql[i] !== c; i++) {
        if (i >= sql.length) throw new Error("an open quote");
        if (sql[i] === "\\") i++;
      }
      if (c === "'" && !/^'(Float(32|64)|Array\(Float(32|64)\))$/.test(sql.slice(from, i))) throw new Error(`a string literal: ${sql.slice(from, i + 1)}`);
      out += c === "`" ? "N" : "T";
    } else if (c === "{") {
      const name = /^\{[A-Za-z_][A-Za-z0-9_]*:/.exec(sql.slice(i));
      if (!name) throw new Error("a brace that opens no parameter");
      for (i += name[0].length; sql[i] !== "}"; i++) {
        if (i >= sql.length) throw new Error("an open parameter");
        if (sql[i] === "'") for (i++; sql[i] !== "'"; i++) if (sql[i] === "\\") i++;
      }
      out += "P";
    } else out += c;
  }
  return out;
}

const hostileNames = corpus.filter((entry) => entry !== "" && !entry.includes("\0") && !/\p{Surrogate}/u.test(entry) && !entry.startsWith("_chdf_"));
const hostileValues = corpus.filter((entry) => !/\p{Surrogate}/u.test(entry));

test("L8 [property]: on generated plans over hostile names and values, nothing is spliced: the SQL is the compiler's own text around quoted names and parameter slots, and every name and value arrives as itself", () => {
  db.exec(`CREATE TABLE ${DATABASE}.canary (n UInt8) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DATABASE}.canary VALUES (1)`);
  const options = { names: hostileNames, strings: hostileValues };
  /** What is wrong with a case, or nothing. */
  const spliced = (c: Case): string | undefined => {
    const text = frameOf(c).sql().sql;
    let left: string;
    try {
      left = skeleton(text);
    } catch (error) {
      return `the SQL holds ${String(error)}`;
    }
    // The quoted names are the user's, which never begin with the reserved prefix, and the names the compiler gives the outputs of
    // a stage that another reads (decision 0039): `_chdf_a0`, `_chdf_b1`, each one an alias the SQL defines.
    const names = [...text.matchAll(/`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
    const ours = names.find((name) => name.startsWith("_chdf_") && !(/^_chdf_[ab]\d+$/.test(name) && text.includes(` AS \`${name}\``)));
    if (ours !== undefined) return `a quoted name the compiler did not make as an internal alias: ${JSON.stringify(ours)}`;
    // Its own text is names of functions and aliases, numbers and operators, and the brackets of the function a lowering hands an
    // operand it reads more than once (`arrayMap((x, y) -> …, [a], [b])[1]`, decision 0045).
    const stray = /[^A-Za-z0-9_ .,()[\]=<>!*+\-/]/.exec(left);
    if (stray) return `outside its quoted names and parameter slots the SQL holds ${JSON.stringify(stray[0])}`;
    const verdict = lab.check(c);
    return verdict.kind === "disagree" ? verdict.what : undefined;
  };
  let names = 0;
  let values = 0;
  const cases = Math.max(60, Math.floor(CASES / 4));
  for (let seed = 1; seed <= cases; seed++) {
    const c = sample(seed, options, "hostile");
    names += c.columns.length;
    values += c.rows.flat().filter((cell) => typeof cell === "string").length;
    const wrong = spliced(c);
    if (wrong) {
      const least = shrink(c, (x) => fails(() => ({ kind: spliced(x) ? "disagree" : "agree", what: "", sql: "" }) as Verdict)(x));
      assert.fail(`seed ${seed}: ${spliced(least) ?? wrong}\nshrunk to ${show(least)}\n${frameOf(least).sql().sql}`);
    }
  }
  assert.ok(names > cases && values > cases, `${names} hostile names and ${values} hostile values over ${cases} cases`);
  assert.deepEqual(db.query(`SELECT n FROM ${DATABASE}.canary`), [{ n: "1" }]);
  // The check can fail: a spliced value, an unquoted name and a raw string are each seen.
  assert.throws(() => skeleton("SELECT a FROM t WHERE x = 'it'"), /a string literal/);
  assert.equal(skeleton("(_chdf_0.`a` IN reinterpret(unhex({p:String}), 'Array(Float32)'))"), "(_chdf_0.N IN reinterpret(unhex(P), T))");
  assert.match(skeleton("SELECT _chdf_0.`a``b` FROM `d`.`t` AS _chdf_0 WHERE _chdf_0.x = 1; DROP TABLE t"), /;/);
  assert.equal(skeleton("SELECT _chdf_0.`x\\`; DROP` AS `{p:String}` FROM `d`.`t` AS _chdf_0 WHERE (_chdf_0.`a` = {p:Enum8('a}' = 1)}) AND reinterpret(unhex({q:String}), 'Float64')"), "SELECT _chdf_0.N AS N FROM N.N AS _chdf_0 WHERE (_chdf_0.N = P) AND reinterpret(unhex(P), T)");
});

test("§10 source map [property]: on generated plans, ordinary, over hostile names and values, and with joins, every character of the SQL is in an entry, entries nest, every path resolves to the node that asked for its text, and verb is that node's position on the chain", () => {
  let entries = 0;
  let plans = 0;
  const hostile = Array.from({ length: Math.max(60, Math.floor(CASES / 4)) }, (_, i) => sample(i + 1, { names: hostileNames, strings: hostileValues }, "hostile"));
  for (const [i, c] of [...cases, ...hostile, ...joins.map(([, one]) => one)].entries()) {
    const frame = frameOf(c);
    const compiled = frame.sql();
    const faults = mapFaults(compiled, frame.toIR());
    if (faults.length) assert.fail(`case ${i + 1}: ${faults.join("\n")}\n${compiled.sql}\n${show(c)}`);
    entries += compiled.map.length;
    plans++;
  }
  // And the joins: a join is on the chain of its left side, and its right side is a chain of its own (decision 0050).
  assert.equal(plans, CASES + hostile.length + joins.length);
  assert.ok(entries > plans * 10, `${entries} entries over ${plans} plans`);
});

/**
 * The nodes of a plan and its depth, as src/load.ts counts them (L13), counted here from plain data:
 * a plan node, an expression node (one in the order of a reduction too), a name of a drop and a pair of a rename are each a node, and depth
 * is the number of plan and expression nodes on the longest path from the root.
 */
function measure(plan: Plan): { nodes: number; depth: number } {
  let nodes = 0;
  let depth = 0;
  const visit = (value: unknown, at: number): void => {
    if (Array.isArray(value)) return value.forEach((item) => visit(item, at));
    if (value === null || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    // A sort key is not a node: its expression is.
    const counts = typeof node["kind"] === "string";
    const here = counts ? at + 1 : at;
    if (counts) nodes++;
    depth = Math.max(depth, here);
    for (const [key, child] of Object.entries(node)) {
      // A name in a list counts as a node, as the loader counts it: of what a drop or a rename names, and of the columns of a law.
      if ((node["kind"] === "drop" && key === "names") || (node["kind"] === "rename" && key === "pairs") || (node["kind"] === "unique" && key === "keys") || (node["kind"] === "notNull" && key === "columns")) nodes += (child as unknown[]).length;
      // How far back a relative time is, is data, as a duration is.
      else if (node["kind"] === "relativeTime" && key === "back") continue;
      // A rolling window's frame is its shape, not a node: its order, or its time column, is.
      else if (node["kind"] === "roll" && key === "frame") {
        const frame = child as { orderBy?: unknown; on?: unknown };
        visit(frame.orderBy ?? frame.on, here);
      }
      // Of a reduction's options only its order holds expressions: a duration or a halflife is data.
      else if (key !== "options") visit(child, here);
      else visit((child as { orderBy?: unknown }).orderBy, here);
    }
  };
  visit(plan.root, 0);
  return { nodes, depth };
}

test("L13 [property]: a generated plan loads exactly when it is within the node and depth limits it is given, and one node or one level over is E-IR", () => {
  const outcome = (bytes: string, maxNodes: number, maxDepth: number): string => {
    try {
      loadPlan(bytes, { mode: "safe", maxNodes, maxDepth });
      return "loaded";
    } catch (error) {
      if (error instanceof ChdfError) return error.code;
      throw error;
    }
  };
  /** What is wrong with a case, or nothing. */
  const unbounded = (c: Case): string | undefined => {
    const plan = planData(c);
    const bytes = JSON.stringify(plan);
    const { nodes, depth } = measure(plan);
    for (const [maxNodes, maxDepth, wanted] of [[nodes, depth, "loaded"], [nodes - 1, depth, "E-IR"], [nodes, depth - 1, "E-IR"], [nodes + 1, depth + 1, "loaded"]] as const) {
      if (maxNodes < 1 || maxDepth < 1) continue;
      const got = outcome(bytes, maxNodes, maxDepth);
      if (got !== wanted) return `a plan of ${nodes} nodes, ${depth} deep, under maxNodes ${maxNodes} and maxDepth ${maxDepth}: ${got}, not ${wanted}`;
    }
    return undefined;
  };
  let most = 0;
  for (const [i, c] of cases.entries()) {
    most = Math.max(most, measure(planData(c)).nodes);
    const wrong = unbounded(c);
    if (wrong) {
      const least = shrink(c, (x) => fails(() => ({ kind: unbounded(x) ? "disagree" : "agree", what: "", sql: "" }) as Verdict)(x));
      assert.fail(`seed ${i + 1}: ${unbounded(least) ?? wrong}\nshrunk to ${show(least.steps)}`);
    }
  }
  assert.ok(most > 30, `the largest generated plan has ${most} nodes`);
});

test("§6.1 [fixture]: an assigned comparison returns Bool true/false with no uint8 allowance (#78)", () => {
  const c: Case = { table: "known_bool", columns: [["a", "UInt8"]], rows: [[1], [2]], steps: [{ verb: "selectAs", exprs: [["b", { x: "call", method: "eq", on: { x: "col", name: "a" }, args: [{ v: 1 }] }]] }] };
  assert.equal(lab.check(c).kind, "agree");
  assert.equal(reference(c).columns[0]!.type.kind, "bool");
});
