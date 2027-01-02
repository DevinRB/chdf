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
import { coverage, isBuilt } from "../dogfood/coverage.ts";
import { fixture, NOW } from "../dogfood/fixture.ts";
import { questions } from "../dogfood/queries.ts";
import { DATABASE as DOGFOOD, spec as dogfoodSpec } from "../dogfood/tables.ts";
import { uses } from "../dogfood/uses.ts";
import { ChdfError, canonicalize, count, law, lit, loadPlan, param, subquery, t, tableRef, wireParams, type BindValue } from "../src/index.ts";
import type { Plan } from "../src/plan.ts";
import { testing } from "../src/rewrite.ts";
import { corpus } from "./corpus.ts";
import { KNOWN, LIMITS, Lab, STATISTIC_TOLERANCE, WRONG_REWRITES, accepts, compare, joinSample, numericSample, planData, reductionSample, reference, refusals, sample, stands, statistics, timeSample, underNull, type Verdict } from "./differential.ts";
import { engine, tablesIn } from "./fixture.ts";
import { DATABASE, REFERENCE_NOW, TYPES, asofCase, bindingsOf, exprCase, frameOf, generateCase, joinCase, limitByCase, orderedRowCase, reached, resampleCase, rollTimeCase, sentOf, show, shrink, sizeOf, temporalCase, unionCase, type Case, type X } from "./generate.ts";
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
const CONSTRUCTORS: Readonly<Record<string, string>> = { count: "count", rowNumber: "rowNumber", rank: "rank", denseRank: "denseRank", ntile: "ntile", percentRank: "percentRank", cumeDist: "cumeDist", nthValue: "nthValue", coalesce: "coalesce", greatest: "greatest", least: "least", ago: "ago", now: "now", lit: "lit", expr: "expr", when: "when", param: "param", "ParamBuilder.optional": "param.optional", "law.unique": "law.unique", "law.notNull": "law.notNull", "law.causal": "law.causal" };

/**
 * Built, and not something a generated plan can reach. Closed both ways: a name here that the generator
 * reaches, or that is no longer built, fails the test, and so does a built member that is not here and not reached.
 */
const NOT_A_PLAN: Readonly<Record<string, string>> = {
  loadPlan: "reads a plan; the L15 property in test/load.test.ts loads every generated plan",
  canonicalize: "writes a plan; the interpreter is handed every plan as these bytes",
  toSource: "writes a plan as text; test/source.test.ts reads every generated plan back from it",
  parseSource: "reads a plan from its text; test/source.test.ts and the L15 property read every generated plan with it",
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
  dictGet: "a server dictionary lookup, which only the server can evaluate (§4.3, decision 0111): test/engine.test.ts pins its lowering and runtime semantics",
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
  "Frame.one": "executes a plan enforcing exactly 1 row (E-LAW otherwise), not a part of a plan: test/terminals.test.ts holds it",
  "Frame.maybeOne": "executes a plan enforcing at most 1 row (E-LAW otherwise), not a part of a plan: test/terminals.test.ts holds it",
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
  "Frame.dedup": "sugar for limitBy(1, { by: keys }) (§5.2, S10, decision 0178): test/engine.test.ts and test/reference-m2.test.ts hold it",
  "Frame.qualify": "sugar for filter(...) with window predicates (§5.2, decisions 0139, 0178): test/engine.test.ts and test/reference-m2.test.ts hold it",
  "Frame.unionByName": "schema-widening union (§5.2, decision 0178): test/engine.test.ts and test/reference-m2.test.ts hold it",
  where: "predicate-typed formula sugar over expr (§5.4, decision 0081): test/expr.test.ts holds it to the fluent form",
  "Frame.withRoles": "says what the columns mean and writes no SQL: test/roles.test.ts holds every generated plan with one in it to the SQL of the plan without",
  rolesOf: "the roles of a plan that exists already: test/roles.test.ts holds it to the roles of the chain that wrote the plan",
  "Catalog.annotate": "a catalog with more roles declared, not a part of a plan",
  "guide (chdf/guide)": "documentation, in its own entry point",
  "functionDocs (chdf/guide)": "documentation lookup, in chdf/guide (decision 0100)",
  "lookupDoc (chdf/guide)": "documentation lookup, in chdf/guide (decision 0100)",
  "searchDocs (chdf/guide)": "documentation search, in chdf/guide (decision 0100)",
  "help (chdf/guide)": "documentation formatter, in chdf/guide (decision 0100)",
  "Builders.planOf": "pack constructor extracting a PlanNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.exprOf": "pack constructor extracting an ExprNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.frame": "pack constructor wrapping a PlanNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.row": "pack constructor wrapping an ExprNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.agg": "pack constructor wrapping an Agg ExprNode (§5.6): test/packs-ts.test.ts holds it",
  "Builders.ident": "a classifier",
  "Builders.fnName": "a classifier",
  "ts.ohlcv": "OHLCV bar helper expanding to core resample().agg() (§5.6, decision 0097): test/packs-ts.test.ts holds it",
  "ts.rollingStats": "rolling mean/std/min/max helper expanding to core roll() (§5.6, decision 0097): test/packs-ts.test.ts holds it",
  "ts.returns": "returns/diff helper expanding to core pctChange()/diff() (§5.6, decision 0097): test/packs-ts.test.ts holds it",
  "ts.zscore": "rolling z-score helper expanding to core roll() (§5.6, decision 0097): test/packs-ts.test.ts holds it",
  "ts.vwap": "cumulative/rolling VWAP helper expanding to core wavg() (§5.6, decision 0097): test/packs-ts.test.ts holds it",
  "ts.lagFeatures": "lag feature helper expanding to core shift() (§5.6, decision 0097): test/packs-ts.test.ts holds it",
  "ts.ewma": "EWMA helper expanding to core shift()/cumSum()/exp() (§5.6, #791, ADR 0261): test/packs-ts.test.ts holds it",
  "exact.wavg": "exact Int256 weighted average expanding to core Agg nodes (§17, decisions 0043, 0097): test/packs-exact.test.ts holds it",
  "exact.var": "exact Int256 variance expanding to core Agg nodes (§17, decisions 0043, 0097): test/packs-exact.test.ts holds it",
  "exact.std": "exact Int256 standard deviation expanding to core Agg nodes (§17, decisions 0043, 0097): test/packs-exact.test.ts holds it",
  "exact.cov": "exact Int256 covariance expanding to core Agg nodes (§17, decisions 0043, 0097): test/packs-exact.test.ts holds it",
  "TypeSpecs.Hint": "a String to the server: its suggestions never reach a plan",
  "TypeSpecs.opaque": "a type outside the modelled subset: the interpreter does not model it either",
  connect: "opens a live connection, not a part of a plan: test/wire.test.ts holds it to §9.1",
  "Connection.database": "configured default database on a live connection, not a part of a plan (#673, decision 0225): test/catalog.test.ts and test/chdb-sources.test.ts hold it",
  "Connection.capabilities": "probed server capabilities, not a part of a plan: test/wire.test.ts holds it",
  "Connection.table": "resolves a qualified or default-database table on a live connection, not a part of a plan (#673, decision 0225): test/catalog.test.ts and test/chdb-sources.test.ts hold it",
  "Connection.attach": "attaches an offline frame to a connection, not a part of a plan",
  "Connection.view": "a parameterized server view, which only a live server defines: test/wire.test.ts pins its SQL",
  "Connection.query": "a raw SQL query source, which only a live server defines: test/wire.test.ts pins its SQL",
  "Connection.inline": "an inline row table source, tested on live ClickHouse in test/wire.test.ts",
  "Connection.insert": "typed batch write path on a live connection, not a part of a plan (ADR 0238): test/connect.test.ts and test/engine.test.ts hold it",
  "Connection.exec": "non-retrying DDL/DML and CompiledQuery insert executor on a live connection, not a part of a plan (ADR 0238): test/connect.test.ts and test/engine.test.ts hold it",
  "Connection.observe": "bounded discovery observation loader returning a new frozen connection (§4.5, L14/observed): test/m3.test.ts and test/catalog.test.ts hold it",
  "Connection.doctor": "a server capability report, not a part of a plan",
  "Connection.disconnect": "closes a connection, not a part of a plan",
  "Connection.cache": "runtime cache control handle on a connection, not a part of a plan: test/opfs-cache.test.ts holds it",
  "CacheHandle.stats": "reports runtime cache hit/miss/entry/byte counters, not a part of a plan: test/opfs-cache.test.ts holds it",
  "CacheHandle.invalidate": "selectively evicts cached query entries by planHash/alias, not a part of a plan: test/opfs-cache.test.ts holds it",
  "CacheHandle.clear": "clears all cached entries (result, schema, estimate), not a part of a plan: test/opfs-cache.test.ts holds it",
  "Table.numRows": "a result table property, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.columns": "a result table schema, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.meta": "a result table metadata record, not a part of a plan",
  "Table.col": "a result table column lookup, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.rows": "a result table row iterator, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.toObjects": "materializes plain row objects, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.toArrays": "materializes row-major arrays, not a part of a plan: test/wire.test.ts holds it to L5",
  "Table.toSerializableRows": "materializes JSON-safe plain row objects (L5, L10, decision 0212), not a part of a plan: test/wire.test.ts and test/io.test.ts hold it",
  "Table.toJson": "serializes a result table to lossless JSON (L5, L10, decision 0212), not a part of a plan: test/wire.test.ts and test/io.test.ts hold it",
  "Table.toCsv": "serializes a result table to RFC-4180 CSV (L5, L10, decision 0212), not a part of a plan: test/wire.test.ts and test/io.test.ts hold it",
  "Table.toNdjson": "serializes a result table to lossless NDJSON (L5, L10, decision 0212), not a part of a plan: test/wire.test.ts and test/io.test.ts hold it",
  "Table.toMarkdown": "formats a GitHub-Flavored Markdown table, not a part of a plan: test/printers.test.ts holds it",
  "Table.toString": "formats a human-readable result preview, not a part of a plan: test/printers.test.ts holds it",
  "Table.toArrow": "encodes a result table to ArrowStream IPC bytes (§9.3): test/arrow.test.ts holds it to L4",
  "Table.detach": "transfers result buffers and invalidates the table (§9.7): test/wire.test.ts holds it",
  "Column.info": "a result column descriptor, not a part of a plan",
  "Column.length": "a result column length, not a part of a plan",
  "Column.nullCount": "a result column null count, not a part of a plan",
  "Column.storage": "a result column backing storage, not a part of a plan: test/wire.test.ts holds it to L5",
  "Column.validity": "a result column validity bitmap, not a part of a plan: test/wire.test.ts holds it to L5",
  "Column.get": "reads one cell of a result column, not a part of a plan: test/wire.test.ts holds it to L5",
  "Column.toFloat64Array": "checked numeric conversion on a result column: test/wire.test.ts holds it to L5",
  "Column.toArray": "materializes column values into a JS array, not a part of a plan: test/wire.test.ts holds it to L5",
  "DecimalValue.unscaled": "an exact decimal value component (L5): test/wire.test.ts holds it",
  "DecimalValue.scale": "an exact decimal value component (L5): test/wire.test.ts holds it",
  "DecimalValue.toString": "formats an exact decimal value without float (L5): test/wire.test.ts holds it",
  "DecimalValue.toJSON": "canonical exact decimal JSON string (L5): test/wire.test.ts holds it",
  "DecimalValue.toNumber": "lossy numeric conversion on a decimal value: test/wire.test.ts holds it",
  "DecimalValue.toFixed": "exact bigint fixed-scale decimal formatting (L5): test/wire.test.ts holds it",
  "InstantValue.ticks": "an exact instant value component (L5): test/wire.test.ts holds it",
  "InstantValue.precision": "an exact instant value component (L5): test/wire.test.ts holds it",
  "InstantValue.tz": "an exact instant value timezone (L5): test/wire.test.ts holds it",
  "InstantValue.epochMs": "millisecond epoch timestamp on an instant value: test/wire.test.ts holds it",
  "InstantValue.toISOString": "formats an exact instant value (L5): test/wire.test.ts holds it",
  "InstantValue.toDate": "lossy Date conversion on an instant value: test/wire.test.ts holds it",
  "InstantValue.toJSON": "canonical UTC ISO JSON string on an instant value: test/wire.test.ts holds it",
  "DateValue.days": "an exact date value component (L5): test/wire.test.ts holds it",
  "DateValue.epochMs": "UTC midnight millisecond epoch on a date value: test/wire.test.ts holds it",
  "DateValue.toISOString": "formats an exact date value (L5): test/wire.test.ts holds it",
  "DateValue.toDate": "UTC midnight Date conversion on a date value: test/wire.test.ts holds it",
  "DateValue.toJSON": "canonical YYYY-MM-DD JSON string on a date value: test/wire.test.ts holds it",
  "DynamicAccessors.is": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.dt": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.inRange": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.at": "untyped dynamic frame accessor; generator draws typed tables",
  createModel: "declarative semantic model constructor (decisions 0082, 0097): test/model.test.ts holds it to core plans",
  summarize: "declarative summarization sugar expanding to core plan nodes (decisions 0082, 0097): test/model.test.ts holds it",
  rollup: "role-driven roll-up sugar expanding to core plan nodes (decisions 0082, 0097): test/model.test.ts holds it",
  validateRequest: "untrusted JSON AnalyticalRequest validator (L8, L11; decisions 0082, 0097): test/model.test.ts holds it",
  safeValidateRequest: "non-throwing multi-error AnalyticalRequest validator (L8, L11; decision 0192): test/model.test.ts holds it",
  fromRequest: "validated JSON AnalyticalRequest planner (L8, L11; decisions 0082, 0097): test/model.test.ts holds it",
  semanticOverlay: "snapshot semantic overlay serializer (decisions 0082, 0097): test/model.test.ts holds it",
  "SemanticModel.db": "semantic table namespace map (decision 0082): test/model.test.ts holds it",
  "SemanticModel.summarize": "declarative summarization over a named table (decision 0082): test/model.test.ts holds it",
  "SemanticModel.rollup": "role-driven roll-up over a named table (decision 0082): test/model.test.ts holds it",
  "SemanticModel.request": "validated JSON AnalyticalRequest planner (decision 0082): test/model.test.ts holds it",
  "SemanticModel.validateRequest": "untrusted JSON AnalyticalRequest validator (decision 0082): test/model.test.ts holds it",
  "SemanticModel.safeValidateRequest": "non-throwing multi-error AnalyticalRequest validator (decision 0192): test/model.test.ts holds it",
  "SemanticModel.toJsonSchema": "deterministic JSON Schema exporter for a semantic model (L10; decision 0192): test/model.test.ts and test/io.test.ts hold it",
  "SemanticModel.describe": "semantic model metadata descriptor (decision 0082): test/model.test.ts holds it",
  "SemanticModel.toOverlay": "snapshot semantic overlay serializer (decision 0082): test/model.test.ts holds it",
  "SemanticTable.database": "semantic table database name",
  "SemanticTable.table": "semantic table name",
  "SemanticTable.frame": "underlying core Frame of a semantic table",
  "SemanticTable.measures": "declared measure names on a semantic table",
  "SemanticTable.dimensions": "declared derived dimension names on a semantic table",
  "SemanticTable.relations": "declared relation names on a semantic table",
  "SemanticTable.select": "typed drill-through projection with relation expansion on a semantic table (decision 0192): test/model.test.ts holds it",
  "SemanticTable.summarize": "declarative summarization over a semantic table (decision 0082): test/model.test.ts holds it",
  "SemanticTable.rollup": "role-driven roll-up over a semantic table (decision 0082): test/model.test.ts holds it",
  "migrateManifest (chdf/sealed)": "legacy v0.5 to v1.0 manifest migrator (§12.4, L11; decision 0142): test/sealed.test.ts holds it",
  "verifyManifest (chdf/sealed)": "strict sealed manifest validator (L11; decisions 0083, 0142): test/sealed.test.ts holds it",
  "canonicalManifestPayload (chdf/sealed)": "deterministic sorted-key manifest/endpoint signing payload (§12.4, L10; decision 0142): test/sealed.test.ts holds it",
  "signManifest (chdf/sealed)": "synchronous pure-TS HMAC-SHA256 manifest signer (§12.4, L10; decision 0142): test/sealed.test.ts holds it",
  "verifyManifestSignature (chdf/sealed)": "synchronous constant-time HMAC-SHA256 manifest verifier (§12.4, L10; decision 0142): test/sealed.test.ts holds it",
  "signManifestAsync (chdf/sealed)": "async WebCrypto Ed25519 / HMAC-SHA256 manifest signer (§12.4; decision 0142): test/sealed.test.ts holds it",
  "verifyManifestSignatureAsync (chdf/sealed)": "async WebCrypto Ed25519 / HMAC-SHA256 manifest verifier (§12.4; decision 0142): test/sealed.test.ts holds it",
  "bindSealedParams (chdf/sealed)": "client-side sealed parameter validator and binder (§12.2; decision 0083): test/sealed.test.ts holds it",
  "createEndpointTransport (chdf/sealed)": "compiler-free sealed HTTP endpoint transport (§12.2; decision 0083): test/sealed.test.ts holds it",
  "createSealedClient (chdf/sealed)": "compiler-free sealed query client (§12.2; decision 0083): test/sealed.test.ts holds it",
  "createSealedHandler (chdf/sealed)": "zero-dependency Web-Fetch server gateway for endpoints.json (§12.2; decision 0135): test/sealed.test.ts holds it",
  "seal (chdf/seal)": "build-time query sealer emitting manifests and server artifacts (§12.2; decision 0083): test/sealed.test.ts holds it",
  "pruneHashes (chdf/seal)": "build-time deployed hash pruner (§12.2; decision 0083): test/sealed.test.ts holds it",
  "synthesizeMv (chdf/seal)": "offline AggregatingMergeTree and Refreshable MATERIALIZED VIEW DDL synthesizer (§12.5, L8, L9, L10; decisions 0143, 0238): test/mv.test.ts holds it",
  "synthesizeBackfill (chdf/seal)": "offline deterministic partition-chunked INSERT / REPLACE PARTITION backfill synthesizer (§12.5, L8, L10; decision 0238): test/mv.test.ts holds it",
  "sealedTypesOf (chdf/seal)": "build-time TypeScript manifest type emitter for typed createSealedClient<M>() (§12.2, L10; decision 0170): test/sealed.test.ts holds it",
  "SealedClient.manifest": "verified sealed manifest property (decision 0083): test/sealed.test.ts holds it",
  "SealedClient.queries": "indexed sealed query map property (decision 0083): test/sealed.test.ts holds it",
  "SealedClient.call": "pure sealed parameter binder returning SealedCall (L10; decision 0083): test/sealed.test.ts holds it",
  "SealedClient.run": "executes a sealed query by alias or hash (§12.2; decision 0083): test/sealed.test.ts holds it",
  "SealedClient.one": "executes a sealed query and asserts exactly one row (§12.2; decision 0185): test/sealed.test.ts holds it",
  "SealedClient.maybeOne": "executes a sealed query and asserts zero or one row (§12.2; decision 0185): test/sealed.test.ts holds it",
  "SealedClient.scalar": "executes a sealed query and extracts a single scalar cell (§12.2; decision 0185): test/sealed.test.ts holds it",
  "SealedClient.stream": "streams sealed query rows via chunked Arrow batches or RowBinary fallback (§12.2; decision 0170): test/sealed.test.ts holds it",
  "SealedClient.options": "executes a sealed parameter options query (§12.2; decision 0083): test/sealed.test.ts holds it",
  "SealedClient.cache": "runtime cache control handle on a sealed client, not a part of a plan: test/sealed.test.ts holds it",
  toLocal: "in-memory local subset entry point over a fetched Table (§5.7, M5 #49, decision 0097): test/local.test.ts holds it",
  "LocalFrame.filter": "in-memory local filter over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.select": "in-memory local column selection over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.drop": "in-memory local column drop over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.rename": "in-memory local column rename over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.assign": "in-memory local computed assign over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.distinct": "in-memory local S5 distinct over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.sortBy": "in-memory local S2 sort over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.limit": "in-memory local limit/offset slice over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.head": "in-memory local head returning a Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.show": "in-memory local show printing and returning a Table (§5.7, decision 0122): test/local.test.ts holds it",
  "LocalFrame.groupBy": "in-memory local groupBy().agg() over a fetched Table (§5.7, M5 #49): test/local.test.ts holds it",
  "LocalFrame.join": "in-memory local S6/S9 equi-join over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.leftJoin": "in-memory local left equi-join over a fetched Table (§5.7, #357, decision 0118): test/local.test.ts holds it",
  "LocalFrame.asofJoin": "in-memory local dual-clock asofJoin over a fetched Table (§5.7, decision 0159): test/local.test.ts holds it",
  "LocalFrame.pipe": "in-memory local pipe transform over a LocalFrame (§5.7, #393, decision 0129): test/local.test.ts holds it",
  "LocalFrame.tap": "in-memory local inspection tap over a LocalFrame (§5.7, #398, decision 0133): test/local.test.ts holds it",
  "LocalFrame.untyped": "static-only dynamic schema cast on LocalFrame (§5.7, #393, decision 0129): test/local.test.ts holds it",
  "LocalFrame.typed": "static-only schema assertion on LocalFrame (§5.7, #393, decision 0129): test/local.test.ts holds it",
  "LocalFrame.info": "pure synchronous FrameInfo schema inspection on LocalFrame (§5.7, #393, decision 0129): test/local.test.ts holds it",
  "LocalFrame.describe": "pure synchronous Profile column summary on LocalFrame (§5.7, #393, decision 0129): test/local.test.ts holds it",
  "LocalFrame.one": "in-memory local single-row terminal enforcing count === 1 (§5.7, decision 0169): test/local.test.ts holds it",
  "LocalFrame.maybeOne": "in-memory local optional-row terminal enforcing count <= 1 (§5.7, decision 0169): test/local.test.ts holds it",
  "LocalFrame.scalar": "in-memory local single-cell terminal with optional strict mode (§5.7, decision 0169): test/local.test.ts holds it",
  "LocalFrame.collect": "in-memory local collect returning a Table (§5.7, M5 #49): test/local.test.ts holds it",
  "Frame.final": "MergeTree storage-engine FINAL modifier (§5.2, §8.1, decision 0136): test/engine.test.ts pins ReplacingMergeTree deduplication",
  "Frame.explode": "ARRAY JOIN / LEFT ARRAY JOIN unnesting (§5.2, §8.1, decision 0139): test/engine.test.ts, test/roles.test.ts, and test/local.test.ts hold it",
  "LocalFrame.explode": "in-memory local explode over a fetched Table (§5.7, decision 0139): test/local.test.ts holds it",
  "LocalFrame.limitBy": "in-memory local per-group slice over a fetched Table (§5.7, decision 0151): test/local.test.ts holds it",
  "LocalFrame.agg": "in-memory local whole-frame aggregation over a fetched Table (§5.7, decision 0151): test/local.test.ts holds it",
  "LocalFrame.union": "in-memory local union over a fetched Table (§5.7, decision 0151): test/local.test.ts holds it",
  "LocalFrame.unionByName": "in-memory local schema-widening union over a fetched Table (§5.7, decision 0178): test/local.test.ts holds it",
  "LocalFrame.dedup": "in-memory local deduplication over a fetched Table (§5.7, S10, decision 0178): test/local.test.ts holds it",
  "LocalFrame.qualify": "in-memory local window-predicate filter over a fetched Table (§5.7, decision 0178): test/local.test.ts holds it",
  "LocalFrame.latestBy": "in-memory local latest-row selection over a fetched Table (§5.7, decision 0151): test/local.test.ts holds it",
  "LocalFrame.expect": "in-memory local invariant assertion and runtime check over a fetched Table (§5.7, §8.3, #513, decision 0161): test/local.test.ts holds it",
  "LocalFrame.distinctValues": "in-memory local distinctValues terminal over a fetched Table (§5.7, #532, decision 0172): test/local.test.ts holds it",
  "LocalFrame.valueCounts": "in-memory local valueCounts terminal over a fetched Table (§5.7, #532, decision 0172): test/local.test.ts holds it",
  "LocalFrame.nanToNull": "in-memory local NaN-to-NULL float sanitizer over a fetched Table (§5.7, S3, #532, decision 0172): test/local.test.ts holds it",
  "LocalFrame.last": "in-memory local relative trailing-window filter over a fetched Table with explicit { now } (§5.7, #532, decision 0172): test/local.test.ts holds it",
  "LocalFrame.resample": "in-memory local S16 time-bucket resampling and fill over a fetched Table (§5.7, S16, #532, decision 0172): test/local.test.ts holds it",
  "StringAccessors.matches": "ergonomic shorthand delegating to str.match() (§5.1, #513, decision 0161)",
  "TypeSpecs.Brand": "a String with a compile-time nominal scheme: its brand never reaches a SQL plan (#513, decision 0161)",
  "law.between": "declarative numeric interval law checked or proved via expect() (§8.3, #513, decision 0161): test/evidence.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  "law.matches": "declarative RE2 pattern law checked or proved via expect() (§8.3, #513, decision 0161): test/evidence.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  "ArrayAccessors.arr.flatten": "nested Array(Array(T)) flatten (decision 0139): generator tables carry 1D arrays; test/engine.test.ts and test/local.test.ts hold it",
  "TypeSpecs.JSON": "native ClickHouse JSON type constructor (§6.1, decision 0139): test/engine.test.ts holds JSON subcolumn queries",
  "TypeSpecs.Tuple": "ClickHouse Tuple type constructor (§6.1, decision 0139): test/engine.test.ts and test/local.test.ts hold Tuple queries",
  "JsonAccessors.jsonPath": "L8-validated JSON subcolumn path extractor (decision 0139): test/engine.test.ts and test/local.test.ts hold it",
  "TupleAccessors.tupleAt": "1-based Tuple positional extractor (decision 0139): test/engine.test.ts and test/local.test.ts hold it",
  "DynamicAccessors.tupleAt": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.lastDayOfMonth": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.isEndOfMonth": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.addMonths": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.addDays": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.startOfQuarter": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.addYears": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.addWeeks": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.startOfWeek": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.startOfMonth": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.startOfYear": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.endOfQuarter": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.endOfYear": "untyped dynamic frame accessor; generator draws typed tables",
  "Frame.insertInto": "compiles a pure parameterized INSERT INTO ... SELECT query without executing writes (§5.2, #464, decision 0150): test/engine.test.ts holds it",
  subquery: "uncorrelated single-column scalar subquery (§5.1, §8.4, #495, decision 0155): test/engine.test.ts, test/local.test.ts, and test/reference.test.ts hold it to ClickHouse and reference parity",
  "CommonKernels.groupArray": "typed collection reduction (§5.3, #531, decision 0177): tools/reductions.ts, test/engine.test.ts, and test/local.test.ts verify all scopes against ClickHouse and reference",
  "CommonKernels.groupUniqArray": "typed unique collection reduction (§5.3, #531, decision 0177): tools/reductions.ts, test/engine.test.ts, and test/local.test.ts verify all scopes against ClickHouse and reference",
  "StringKernels.stringAgg": "typed string aggregation reduction (§5.3, #531, decision 0177): tools/reductions.ts, test/engine.test.ts, and test/local.test.ts verify all scopes against ClickHouse and reference",
  "CommonKernels.any": "arbitrary pick reduction (§5.3, #531, decision 0177): tools/reductions.ts, test/engine.test.ts, and test/local.test.ts verify all scopes against ClickHouse and reference",
  "CommonKernels.anyLast": "arbitrary last pick reduction (§5.3, #531, decision 0177): tools/reductions.ts, test/engine.test.ts, and test/local.test.ts verify all scopes against ClickHouse and reference",
  "CoreOps.nullIf": "sentinel null-substitution built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "CoreOps.mapValues": "lookup-record sugar expanding to case/multiIf (§5.1, #539, decision 0179): test/engine.test.ts and test/local.test.ts hold it",
  "OrderOps.clamp": "range-clamping built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "StringAccessors.str.ilike": "case-insensitive LIKE built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "StringAccessors.str.replaceOne": "first-occurrence replacement built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "StringAccessors.str.extractAll": "all-matches RE2 extractor built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "ArrayAccessors.arr.join": "string array join built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "ArrayAccessors.arr.reverse": "array reverse built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "ArrayAccessors.arr.slice": "1-based array slice built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "ArrayAccessors.arr.indexOf": "1-based array search built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "ArrayAccessors.arr.min": "array minimum built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "ArrayAccessors.arr.max": "array maximum built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "MapAccessors.map.at": "namespaced map lookup sugar delegating to at() (§5.1, #539, decision 0179): test/engine.test.ts and test/local.test.ts hold it",
  "MapAccessors.map.keys": "namespaced map keys sugar delegating to keys() (§5.1, #539, decision 0179): test/engine.test.ts and test/local.test.ts hold it",
  "MapAccessors.map.values": "map values built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "MapAccessors.map.contains": "map key membership built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "MapAccessors.map.len": "map entry count built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "JsonAccessors.jsonHas": "L8-validated JSON key existence built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "JsonAccessors.jsonKeys": "L8-validated JSON key list built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "TupleAccessors.tupleField": "named Tuple field extractor built-in (§5.1, #539, decision 0179): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "DynamicAccessors.map": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.arr": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.tupleField": "untyped dynamic frame accessor; generator draws typed tables",
  "Frame.dropMatching": "compile-time sugar desugaring to drop() (§5.2, #539, decision 0179): test/builders.test.ts and test/engine.test.ts hold it",
  "Frame.renameWith": "compile-time sugar desugaring to rename() (§5.2, #539, decision 0179): test/builders.test.ts and test/engine.test.ts hold it",
  "LocalFrame.dropMatching": "in-memory local dropMatching sugar over a fetched Table (§5.7, #539, decision 0179): test/local.test.ts holds it",
  "LocalFrame.renameWith": "in-memory local renameWith sugar over a fetched Table (§5.7, #539, decision 0179): test/local.test.ts holds it",
  "LocalFrame.c": "frozen null-prototype column namespace on LocalFrame (L2, #572, decision 0183): test/local.test.ts holds it",
  "LocalFrame.col": "column accessor by name on LocalFrame (L2, #572, decision 0183): test/local.test.ts holds it",
  "LocalFrame.semiJoin": "in-memory local semi-join sugar over a fetched Table (§5.7, #572, decision 0183): test/local.test.ts holds it",
  "LocalFrame.antiJoin": "in-memory local anti-join sugar over a fetched Table (§5.7, #572, decision 0183): test/local.test.ts holds it",
  "LocalFrame.ledger": "pure synchronous pre-execution Ledger inspection on LocalFrame (§8.3, L10, #572, decision 0183): test/local.test.ts holds it",
  "LocalFrame.toArrow": "in-memory local ArrowStream IPC encoder via Table.toArrow() (§5.7, #572, decision 0183): test/local.test.ts holds it",
  "Frame.selectMatching": "compile-time sugar desugaring to select() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.assignEach": "compile-time sugar desugaring to assign() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.fillNull": "compile-time sugar desugaring to assign() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.dropNull": "compile-time sugar desugaring to filter(notNull) (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.cast": "compile-time sugar desugaring to assign() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.topN": "compile-time sugar desugaring to sortBy+limit/limitBy or qualify(rank) (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.countBy": "compile-time sugar desugaring to groupBy().count() (+ sortBy) (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.withTotals": "compile-time sugar appending a ratio-safe grand-total row via union() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Frame.pivot": "compile-time sugar desugaring to conditional groupBy().agg() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "Grouped.count": "compile-time sugar desugaring to Grouped.agg({ [as]: count() }) (§5.2, #569, decision 0188): test/builders.test.ts and test/engine.test.ts hold it",
  "Grouped.withTotals": "compile-time sugar enabling ratio-safe grand-total union on Grouped.agg()/count() (§5.2, #569, decision 0188): test/builders.test.ts, test/roles.test.ts, and test/engine.test.ts hold it",
  "LocalFrame.selectMatching": "in-memory local selectMatching sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.assignEach": "in-memory local assignEach sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.fillNull": "in-memory local fillNull sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.dropNull": "in-memory local dropNull sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.cast": "in-memory local cast sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.topN": "in-memory local topN sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.countBy": "in-memory local countBy sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.withTotals": "in-memory local ratio-safe withTotals sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalFrame.pivot": "in-memory local pivot sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalGrouped.agg": "in-memory local grouped aggregation over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalGrouped.count": "in-memory local grouped count sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "LocalGrouped.withTotals": "in-memory local grouped withTotals sugar over a fetched Table (§5.7, #569, decision 0188): test/local.test.ts holds it",
  "law.in": "declarative membership law checked or proved via expect() (§8.3, #539, decision 0179): test/evidence.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  connectFromEnv: "async runtime-neutral environment connection helper (§9.2, #575, decision 0186): test/transport.test.ts holds it",
  "Frame.exists": "async existence terminal executing LIMIT 1 (§5.2, #575, decision 0186): test/terminals.test.ts holds it",
  "Frame.count": "async row-count terminal returning exact bigint (§5.2, #575, decision 0186): test/terminals.test.ts holds it",
  "LocalFrame.exists": "synchronous local existence terminal over a fetched Table (§5.7, #575, decision 0186): test/local.test.ts holds it",
  "LocalFrame.count": "synchronous local row-count terminal over a fetched Table (§5.7, #575, decision 0186): test/local.test.ts holds it",
  "Table.isEmpty": "result table emptiness property, not a part of a plan (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.at": "result table index accessor supporting negative indices (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.first": "result table first-row accessor (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.last": "result table last-row accessor (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.one": "result table single-row accessor enforcing count === 1 with E-LAW (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.maybeOne": "result table optional-row accessor enforcing count <= 1 with E-LAW (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.map": "result table row projection helper (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.filter": "result table row filter helper (#575, decision 0186): test/terminals.test.ts holds it",
  "Table.slice": "zero-copy result table row slice view (#673, decision 0225): test/io.test.ts holds it",
  "Table.head": "zero-copy result table prefix view (#673, decision 0225): test/io.test.ts holds it",
  "Table.toLocal": "result table bridge into LocalFrame via registered toLocal hook (#575, decision 0186): test/terminals.test.ts, test/local.test.ts, and test/sealed.test.ts hold it",
  agoDate: "calendar-date relative time helper returning Date32 (§11.3, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  all: "variadic AND combinator skipping undefined (§5.1, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  any: "variadic OR combinator skipping undefined (§5.1, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  concat: "auto-coercing string concatenation helper expanding to str.concat (§5.1, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  concatWs: "NULL-skipping separator concatenation built-in str.concatWs (§5.1, #574, decision 0184): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "CoreOps.eqNullSafe": "null-safe equality operator EQ_NULL_SAFE (§5.1, S27, #574, decision 0184): test/engine.test.ts, test/local.test.ts, and test/source.test.ts hold it",
  "CoreOps.notIn": "negated membership sugar expanding to isIn(values).not() (§5.1, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  "CoreOps.tryCast": "safe scalar cast built-in returning Nullable(T) (§5.1, S8, #574, decision 0184): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "NumericOps.rsub": "reversed subtraction sugar expanding to lhs.sub(x) (§5.1, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  "NumericOps.rdiv": "reversed division sugar expanding to lhs.div(x) (§5.1, #574, decision 0184): test/expr.test.ts, test/engine.test.ts, and test/local.test.ts hold it",
  "NumericOps.divOrNull": "safe division sugar expanding to div().finiteOrNull() (§5.1, S14, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "NumericOps.divOrZero": "safe division sugar expanding to divOrNull().fillNull(0) (§5.1, S14, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "FloatOps.isFinite": "finiteness predicate IS_FINITE (§5.1, S3, #574, decision 0184): test/engine.test.ts, test/local.test.ts, and test/source.test.ts hold it",
  "FloatOps.isInfinite": "infinity predicate IS_INFINITE (§5.1, S3, #574, decision 0184): test/engine.test.ts, test/local.test.ts, and test/source.test.ts hold it",
  "FloatOps.finiteOrNull": "non-finite-to-NULL guard FINITE_OR_NULL (§5.1, S3, #574, decision 0184): test/engine.test.ts, test/local.test.ts, and test/qf.test.ts hold it",
  "StringAccessors.str.icontains": "case-insensitive UTF-8 substring built-in (§5.1, #574, decision 0184): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "TimeAccessors.endOfMonth": "month-end alias delegating to lastDayOfMonth (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "TimeAccessors.endOfWeek": "ISO Sunday week-end built-in endOfWeek (§5.1, #574, decision 0184): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "TimeAccessors.dt.toUnixTimestamp": "signed Int64 epoch tick built-in dt.toUnixTimestamp (§5.1, #574, decision 0184): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "TimeAccessors.dt.endOfMonth": "namespaced month-end alias delegating to lastDayOfMonth (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "TimeAccessors.dt.endOfWeek": "namespaced week-end alias delegating to endOfWeek (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "DateAccessors.endOfMonth": "month-end alias delegating to lastDayOfMonth (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "DateAccessors.endOfWeek": "ISO Sunday week-end built-in endOfWeek (§5.1, #574, decision 0184): test/builtins.test.ts, test/engine.test.ts, and test/local.test.ts hold it to ClickHouse and reference",
  "DateAccessors.dt.toUnixTimestamp": "signed Int64 epoch tick built-in dt.toUnixTimestamp on Date/Date32 (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "DateAccessors.dt.endOfMonth": "namespaced month-end alias delegating to lastDayOfMonth (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "DateAccessors.dt.endOfWeek": "namespaced week-end alias delegating to endOfWeek (§5.1, #574, decision 0184): test/engine.test.ts and test/local.test.ts hold it",
  "DynamicAccessors.endOfMonth": "untyped dynamic frame accessor; generator draws typed tables",
  "DynamicAccessors.endOfWeek": "untyped dynamic frame accessor; generator draws typed tables",
  window: "reusable window specification constructor desugaring to core over/cum/roll/shift scopes (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.by": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.orderBy": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.rows": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.window": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.on": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.closed": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.minPeriods": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.support": "window specification property, not a part of a plan (#571, decision 0189)",
  "WindowSpec.rowNumber": "bound ranking sugar delegating to rowNumber().over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.rank": "bound ranking sugar delegating to rank().over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.denseRank": "bound ranking sugar delegating to denseRank().over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.ntile": "bound ranking sugar delegating to ntile(n).over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.percentRank": "bound ranking sugar delegating to percentRank().over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.cumeDist": "bound ranking sugar delegating to cumeDist().over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "WindowSpec.nthValue": "bound ranking sugar delegating to nthValue(expr, n).over(spec) (§5.3, #571, decision 0189): test/builders.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "CommonKernels.lag": "causal backward shift alias delegating to shift(n, opts) (§5.3, #571, decision 0189): test/builders.test.ts, test/causal.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "CommonKernels.lead": "forward lookahead shift alias delegating to shift(-n, opts) (§5.3, #571, decision 0189): test/builders.test.ts, test/causal.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "Frame.fullJoin": "sugar for join(..., { how: 'full' }) (§5.2, #571, decision 0189): test/builders.test.ts and test/engine.test.ts hold it",
  "Frame.crossJoin": "Cartesian product CROSS JOIN verb (§5.2, #571, decision 0189): test/builders.test.ts, test/roles.test.ts, test/causal.test.ts, test/local.test.ts, and test/engine.test.ts hold it",
  "LocalFrame.fullJoin": "in-memory local full outer join sugar over a fetched Table (§5.7, #571, decision 0189): test/local.test.ts holds it",
  "LocalFrame.crossJoin": "in-memory local Cartesian crossJoin over a fetched Table (§5.7, #571, decision 0189): test/local.test.ts holds it",
  "WindowSpec.preceding": "window specification property, not a part of a plan (#580, decision 0193)",
  "WindowSpec.following": "window specification property, not a part of a plan (#580, decision 0193)",
  windowFunnel: "typed conversion-funnel reduction (§5.3, #580, decision 0193): tools/reductions.ts, test/engine.test.ts, test/local.test.ts, and test/reference.test.ts hold it",
  "CommonKernels.topK": "typed top-K most frequent values reduction (§5.3, #580, decision 0193): tools/reductions.ts, test/engine.test.ts, test/local.test.ts, and test/reference.test.ts hold it",
  "NumericKernels.quantiles": "typed multi-level R-7 quantiles reduction (§5.3, #580, decision 0193): tools/reductions.ts, test/engine.test.ts, test/local.test.ts, and test/reference.test.ts hold it",
  "Frame.unpivot": "wide-to-long unpivot verb lowering to parallel ARRAY JOIN (§5.2, #580, decision 0193): test/engine.test.ts, test/roles.test.ts, test/local.test.ts, and test/reference.test.ts hold it",
  "Frame.sample": "ClickHouse MergeTree SAMPLE/OFFSET scan modifier (§5.2, #580, decision 0193): test/engine.test.ts, test/roles.test.ts, and test/local.test.ts hold it",
  "Grouped.withRollup": "GROUP BY ... WITH ROLLUP subtotal modifier (§5.2, #580, decision 0193): test/engine.test.ts, test/roles.test.ts, test/local.test.ts, and test/reference.test.ts hold it",
  "Grouped.withCube": "GROUP BY ... WITH CUBE subtotal modifier (§5.2, #580, decision 0193): test/engine.test.ts, test/roles.test.ts, test/local.test.ts, and test/reference.test.ts hold it",
  "LocalFrame.unpivot": "in-memory local wide-to-long unpivot over a fetched Table (§5.7, #580, decision 0193): test/local.test.ts holds it",
  "LocalFrame.sample": "in-memory local deterministic row-hash sampling over a fetched Table (§5.7, L10, #580, decision 0193): test/local.test.ts holds it",
  "LocalGrouped.withRollup": "in-memory local grouped WITH ROLLUP over a fetched Table (§5.7, #580, decision 0193): test/local.test.ts holds it",
  "LocalGrouped.withCube": "in-memory local grouped WITH CUBE over a fetched Table (§5.7, #580, decision 0193): test/local.test.ts holds it",
  "LocalFrame.bind": "in-memory local parameter binding over a fetched Table (§5.7, S25, S26, #620, decision 0214): test/local.test.ts holds it",
  "LocalFrame.withRoles": "in-memory local role declaration and hint narrowing over a fetched Table (§5.7, §8.1, #620, decision 0214): test/local.test.ts holds it",
  "LocalFrame.roles": "in-memory local role report over a fetched Table (§5.7, §8.1, L12, #620, decision 0214): test/local.test.ts holds it",
  "LocalFrame.advise": "in-memory local static advisories over a fetched Table (§5.7, §13, L10, #620, decision 0214): test/local.test.ts holds it",
  "LocalFrame.checkCausal": "in-memory local causal certification over a fetched Table (§5.7, §8.2, L10, #620, decision 0214): test/local.test.ts holds it",
  "LocalFrame.values": "in-memory synchronous value discovery over a fetched Table (§5.7, L10, #620, decision 0214): test/local.test.ts holds it",
  formatSql: "pure SQL display formatter, not a part of a plan (§6.3, #708, decision 0233): test/printers.test.ts holds it",
  encodeCursor: "lossless base64url cursor encoder, not a part of a plan (L5, L10, ADR 0240): test/terminals.test.ts and test/react.test.ts hold it",
  decodeCursor: "lossless base64url cursor decoder, not a part of a plan (L5, L10, L11, ADR 0240): test/terminals.test.ts and test/react.test.ts hold it",
  "Table.nextCursor": "encodes the last row's sort keys into a base64url cursor token (L5, ADR 0240): test/terminals.test.ts and test/react.test.ts hold it",
  "Frame.after": "keyset cursor pagination sugar over filter()+sortBy() (L8, S2, S26, ADR 0240): test/terminals.test.ts and test/engine.test.ts hold it",
  "LocalFrame.after": "in-memory keyset cursor pagination sugar over filter()+sortBy() (ADR 0240): test/terminals.test.ts holds it",
  "TypeSpec.text": "canonical type text field on TypeSpec, not a part of a plan (#708, decision 0233): test/printers.test.ts holds it",
  "TypeSpec.suggested": "optional suggested-values hint on TypeSpec, not a part of a plan (#708, decision 0233)",
  "TypeSpec.brand": "optional nominal identifier brand on TypeSpec, not a part of a plan (#708, decision 0233)",
  "TypeSpec.toString": "canonical type text formatter on TypeSpec, not a part of a plan (#708, decision 0233): test/printers.test.ts holds it",
  "Frame.toString": "compact human-readable Frame summary, not a part of a plan (#708, decision 0233): test/printers.test.ts holds it",
  "CompiledQuery.planHash": "compiled query metadata field, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.irVersion": "compiled query metadata field, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.compilerVersion": "compiled query metadata field, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.sql": "compiled query SQL text field, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.wireSql": "compiled query wire SQL text field, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.codec": "compiled query wire codec field, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.params": "compiled query parameter list, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.unbound": "compiled query unbound parameter metadata, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.settings": "compiled query ClickHouse settings list, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.opaque": "compiled query opaque-node path list, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.map": "compiled query source-map entries, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.asOf": "compiled query resolved anchor instant, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.relative": "compiled query unresolved relative-time references, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.checks": "compiled query runtime checks metadata, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.ledger": "compiled query proof ledger, not a part of a plan (#708, decision 0233)",
  "CompiledQuery.format": "display-only SQL formatter on CompiledQuery (#708, decision 0233): test/printers.test.ts holds it",
  "CompiledQuery.toString": "returns canonical CompiledQuery.sql (#708, decision 0233): test/printers.test.ts holds it",
  "Table.tail": "zero-copy trailing row slice on a fetched Table (§6.3, #708, decision 0233): test/printers.test.ts holds it",
  "Table.show": "prints a formatted Table preview and returns this (§6.3, #708, decision 0233): test/printers.test.ts holds it",
  "Table.toHtml": "HTML-escaped notebook preview formatter on Table (§6.3, #708, decision 0233): test/printers.test.ts holds it",
  "LocalFrame.tail": "in-memory trailing row slice over a LocalFrame (§6.3, #708, decision 0233): test/printers.test.ts holds it",
  "SemanticModel.withDerivedMeasures": "semantic model derived-measure layering helper (§4.3, #708, decision 0233): test/model.test.ts holds it",
  "SealedClient.paramSchema": "Standard Schema v1.1 validator/JSON-Schema view over sealed query parameters (L10, #746, ADR 0243): test/standard-schema.test.ts holds it",
  "SemanticModel.requestSchema": "Standard Schema v1.1 validator/JSON-Schema view over AnalyticalRequest (L10, #746, ADR 0243): test/standard-schema.test.ts holds it",
  "TypeSpec.~standard": "lazy Standard Schema v1.1 descriptor attached to TypeSpec (L10, #746, ADR 0243): test/standard-schema.test.ts holds it",
  fromStandardSchema: "pure Standard Schema v1.1 to SchemaSpec adapter, not a part of a plan (L10, #746, ADR 0243): test/standard-schema.test.ts holds it",
  externalTable: "in-memory external table source with multipart/chdb/local payload, not a standalone plan combinator (#750, ADR 0247): test/dual-exec.test.ts holds it",
  "Frame.joinLocal": "sugar over externalTable() + join/semiJoin/antiJoin/asofJoin (#750, ADR 0247): test/dual-exec.test.ts holds it",
  "LocalFrame.joinLocal": "in-memory parity sugar over LocalFrame joins (#750, ADR 0247): test/dual-exec.test.ts holds it",
  "CompiledQuery.externalTables": "optional compiled multipart external-table payload metadata (#750, ADR 0247): test/dual-exec.test.ts holds it",
  cols: "static column selector namespace desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.all": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.numeric": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.string": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.temporal": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.measures": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.dimensions": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.byType": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.matching": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.exclude": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.prefix": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "ColsNamespace.suffix": "static column selector desugaring to existing IR nodes (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "Frame.nest": "Malloy-style nest() desugaring to groupBy().agg(groupArray(accurateCast(tuple(...)))) (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "LocalFrame.nest": "in-memory Malloy-style nest() parity evaluator (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  camelCasePlugin: "Kysely-style ConnectionPlugin for snake_case <-> camelCase mapping (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  tenantRlsPlugin: "Kysely-style ConnectionPlugin enforcing L8-parameterized tenant RLS (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "Connection.withPlugin": "returns a plugin-scoped Connection sharing transport (#753, ADR 0250): test/wave-f8a.test.ts holds it",
  "Column.getBytes": "zero-copy raw binary view on String/FixedString result columns (L5, #788, ADR 0258): test/geo-core.test.ts holds it",
  "Column.toBytes": "materializes zero-copy raw binary views for String/FixedString result columns (L5, #788, ADR 0258): test/geo-core.test.ts holds it",
  "TypeSpecs.Point": "ClickHouse native Point geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.Ring": "ClickHouse native Ring geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.LineString": "ClickHouse native LineString geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.MultiPoint": "ClickHouse native MultiPoint geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.MultiLineString": "ClickHouse native MultiLineString geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.Polygon": "ClickHouse native Polygon geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.MultiPolygon": "ClickHouse native MultiPolygon geospatial type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.Geometry": "ClickHouse native Geometry Variant type (#782, ADR 0258): test/geo-core.test.ts holds it across RowBinary, ArrowStream, and live ClickHouse",
  "TypeSpecs.H3Index": "branded Uber H3 spatial index type stored as UInt64 (#782, ADR 0258): test/geo-core.test.ts holds it",
  ...Object.fromEntries(
    [
      "point", "lon", "lat", "toH3", "h3IsValid", "h3Res", "h3Parent", "h3Children", "h3KRing", "h3Distance",
      "h3AreaM2", "h3ToGeo", "h3ToBoundary", "h3IsPentagon", "h3Line", "h3PointDistM", "h3ToString", "stringToH3",
      "h3PolygonToCells", "geohashEncode", "geohashDecode", "geohashesInBox", "distanceM", "greatCircleM",
      "greatCircleAngle", "haversineM", "pointInPolygon", "polygonAreaCartesian", "polygonsIntersectionCartesian",
      "polygonsUnionCartesian", "wkb", "wkt", "readWktPoint", "readWktRing", "readWktLineString", "readWktPolygon",
      "readWktMultiPolygon", "readWkbPoint", "readWkbRing", "readWkbLineString", "readWkbPolygon", "readWkbMultiPolygon",
      "mvtBbox", "mvtEncodeGeom",
    ].map((op) => [
      `GeoBuilders.${op}`,
      "closed L9-safe ClickHouse geospatial/H3/WKB/MVT builder (#782, ADR 0258): test/geo-core.test.ts holds it across ClickHouse 26.8 & 26.12",
    ]),
  ),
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
const nodesOf = (x: X): number => (x.x === "call" ? 1 + nodesOf(x.on) + x.args.reduce((n, arg) => n + ("x" in arg ? nodesOf(arg) : "tuple" in arg ? arg.tuple.reduce((s, el) => s + nodesOf(el), 0) : 1), 0) : x.x === "is" ? 1 + nodesOf(x.on) : 1);
/** Every parameter an expression names. */
const paramsOf = (x: X): string[] => (x.x === "param" ? [x.name] : x.x === "is" ? paramsOf(x.on) : x.x === "call" ? [...paramsOf(x.on), ...x.args.flatMap((arg) => ("x" in arg ? paramsOf(arg) : "tuple" in arg ? arg.tuple.flatMap(paramsOf) : "p" in arg ? [arg.p] : []))] : []);
/** Every column an expression names. */
const namesOf = (x: X): string[] => (x.x === "col" ? [x.name] : x.x === "is" ? namesOf(x.on) : x.x === "call" ? [...namesOf(x.on), ...x.args.flatMap((arg) => ("x" in arg ? namesOf(arg) : "tuple" in arg ? arg.tuple.flatMap(namesOf) : []))] : []);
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

test("plan generator reaches every built verb, expression, reduction, constructor, and type", () => {
  // Draw the M2 generators (whose differential checks live in test/reference-m2.test.ts) without running the engine or interpreter,
  // so every built verb, expression, reduction, constructor and type they reach is still recorded in `reached`.
  const exprCases: Case[] = [];
  for (let seed = 1; seed <= CASES; seed++) {
    exprCases.push(exprCase(seed));
    temporalCase(seed);
    resampleCase(seed);
    orderedRowCase(seed);
    rollTimeCase(seed);
    unionCase(seed);
    asofCase(seed);
    limitByCase(seed);
  }
  const types = new Set(
    [...cases, ...exprCases]
      .flatMap((c) => c.columns.map(([, type]) => type))
      .flatMap((type) => type.match(/[A-Za-z]+\d*/g) ?? [])
      .flatMap((name) => (/^Enum(8|16)$/.test(name) ? [name, "Enum"] : [name])),
  );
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
  const built = coverage().members.filter((m) => isBuilt(m.status)).map((m) => m.name);
  assert.ok(built.length > 80, `${built.length} members are built`);
  const unreached = built.filter((member) => !reaches(member));
  // Newly built members fail here until added to the generator and interpreter.
  assert.deepEqual(unreached.sort(), [...Object.keys(NOT_A_PLAN), ...NOT_COMPILED].sort(), "unreached built members must match NOT_A_PLAN + NOT_COMPILED");
  for (const member of NOT_COMPILED) {
    // Verify each member listed in NOT_COMPILED still fails to compile with E-CAPABILITY.
    const frame = uses[member]!() as unknown as { sql(): unknown };
    assert.throws(() => frame.sql(), /^ChdfError: E-CAPABILITY: Compiling /, `${member} now compiles: remove from NOT_COMPILED and add generator/interpreter coverage`);
  }
  for (const verb of ["filter", "select", "drop", "rename", "assign", "sortBy", "limit", "distinct", "distinctValues", "valueCounts", "groupBy", "agg", "pipe", "untyped", "typed", "bind"]) {
    assert.ok(reached.has(`Frame.${verb}`) && built.includes(`Frame.${verb}`), verb);
  }
  // Verify decisions/0026 numeric conversions appear in generated SQL.
  const compiledCases = cases.map((c) => lab.compile(c));
  const sent = compiledCases.map(({ compiled }) => compiled.sql);
  const converted = { "neg of UInt64 or UInt128": /negate\(toInt(128|256)\(/, "wide integer with float": / [-+*] toFloat64\(|\(toFloat64\((?:[^()]|\([^()]*\))*\) [-+*] /, "pow of wide base": /pow\(toFloat64\(/, "pow with wide exponent": /pow\(.*, toFloat64\(/ };
  for (const [what, shape] of Object.entries(converted)) assert.ok(sent.some((sql) => shape.test(sql)), `no generated case exercises ${what}`);
  // Presence flags (spec §10): verify all expected flag patterns appear and none appear under NOT (decisions 0030, 0032).
  const late = cases.filter((c) => bindingsOf(c, true).size);
  assert.ok(late.length >= CASES / 25, `${late.length} cases leave a parameter unbound`);
  assert.ok(late.some((c) => Object.keys(sentOf(c)).length) && late.some((c) => Object.keys(sentOf(c)).length < bindingsOf(c, true).size), "unbound optional parameters should be both bound and omitted across generated cases");
  const flag = "\\{_chdf_set_\\w+:UInt8\\}";
  const flagged = {
    "in AND": `\\(${flag} = 0 OR `, "in OR": `\\(${flag} = 1 AND `, "on negated predicate": `\\(${flag} = [01] (?:OR|AND) \\(NOT `, "in reduction where": `If\\(\\(${flag}|\\(if\\(\\(${flag}`,
    "guarding all-optional OR": `${flag} = 0\\)? AND `, "guarding all-optional AND": `${flag} = 1\\)? OR `,
  };
  for (const [what, shape] of Object.entries(flagged)) assert.ok(sent.some((sql) => new RegExp(shape).test(sql)), `no generated case exercises presence flag ${what}`);
  for (const sql of sent) {
    assert.ok(!sql.replace(new RegExp(`${flag} = [01]\\b`, "g"), "").includes("_chdf_set_"), `unexpected presence flag form in SQL: ${sql}`);
    for (let at = sql.indexOf("(NOT "); at >= 0; at = sql.indexOf("(NOT ", at + 1)) {
      let [depth, to] = [0, at];
      do depth += sql[to] === "(" ? 1 : sql[to] === ")" ? -1 : 0; while (depth > 0 && ++to < sql.length);
      assert.ok(!sql.slice(at, to).includes("_chdf_set_"), `presence flag must not appear inside NOT: ${sql}`);
    }
  }
  // Staging (decision 0039): the chains that now share a stage are drawn, each counted where the source map puts the two verbs in
  // one SELECT, and so are the shapes staging has a rule for: a column past the bound, a projection after a reduction of every
  // row (joined and not), a column built from such a reduction that the server could fold, and a reduction behind a presence
  // flag used inside a new expression or followed by distinct.
  const staged = compiledCases.map(({ frame, compiled }) => stagesOf(compiled, frame.toIR()));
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
        for (const arg of x.args) {
          if ("x" in arg) walk(arg);
          else if ("tuple" in arg) for (const el of arg.tuple) walk(el);
        }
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
    "a computed column written again": compiledCases.filter(({ frame, compiled }) => writtenAgain(compiled, frame.toIR()) > 0).length,
    [`a column of more than ${REWRITE_MOST} expression nodes that a later verb uses`]: cases.filter(usesLarge).length,
    "a comparison over a reduction of every row, some range empty, moved or kept": cases.filter((c) => c.steps.some((step, i) => step.verb === "agg" && step.keys === null && c.steps.slice(i + 1).some((later) => later.verb === "assign" && later.exprs.some(([, x]) => x.x === "call" && /^(between|and)$/.test(x.method))))).length,
    "a reduction of every row whose only measure is a null test or an empty list of a reduction": cases.filter((c) => c.steps.some((step) => step.verb === "agg" && step.keys === null && step.measures.length === 1 && step.measures[0]![1].x === "call" && /^(isNull|notNull|isIn)$/.test((step.measures[0]![1] as { method: string }).method))).length,
    "a reduction of every row with only compound comparison measures (#159)": cases.filter((c) => c.steps.some((step) => step.verb === "agg" && step.keys === null && step.measures.every(([, mx]) => mx.x === "call" && /^(and|not|between)$/.test(mx.method)))).length,
    "a reduction behind a presence flag, used inside a not": cases.filter((c) => flaggedMeasure(c, (step, measures) => (step.verb === "selectAs" || step.verb === "assign") && step.exprs.some(([, x]) => x.x !== "col" && namesOf(x).some((name) => measures.has(name))))).length,
    "a reduction behind a presence flag, followed by distinct": cases.filter((c) => flaggedMeasure(c, (step) => step.verb === "distinct")).length,
    "a computed column named after an input column another expression reads, which reads it itself, joined in the stage that reads the table where a literal would not": cases.filter((c) => hider(c) === "itself" && tableStage(c) && !tableStage({ ...c, steps: [...c.steps.slice(0, -1), readingNothing(c.steps.at(-1)!)] })).length,
    "a computed column named after an input column another expression reads, which does not, in a stage of its own where reading itself would join": cases.filter((c) => hider(c) === "not" && !tableStage(c) && tableStage({ ...c, steps: [...c.steps.slice(0, -1), readingItself(c.steps.at(-1)!)] })).length,
  };
  for (const [what, n] of Object.entries(drawn)) assert.ok(n >= CASES / 50, `too few generated cases (${n}) for ${what}: ${JSON.stringify(drawn)}`);
  if (process.env["CHDF_REFERENCE_REPORT"]) console.log(JSON.stringify(drawn));
  // And the edges are in the data: NULL, NaN, both zeros, the infinities, the ends of the integers, the empty string and the empty table.
  const cells = cases.flatMap((c) => c.rows.flat());
  for (const edge of [null, NaN, -0, Infinity, -Infinity, "", 127n, -128n, 18446744073709551615n, -(2n ** 255n)]) assert.ok(cells.some((cell) => Object.is(cell, edge)), `no cell is ${show(edge)}`);
  assert.ok(cases.some((c) => c.rows.length === 0), "no table is empty");
  assert.ok(cases.some((c) => new Set(c.rows.map((row) => show(row))).size < c.rows.length), "no table repeats a row");
});

test("enabling generator tails does not alter the prefix steps of generated cases", () => {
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

test("generator output is deterministic per seed and all skipped cases cite a known open rule", () => {
  for (const seed of [1, 7, 42]) assert.equal(show(generateCase(seed)), show(generateCase(seed)));
  assert.notEqual(show(generateCase(1)), show(generateCase(2)));
  for (const why of refusals.keys()) assert.ok(why in UNSPECIFIED || why in INDETERMINATE, why);
});

// ---- generated cases ------------------------------------------------------------------------------

test("generated fixture tables load into ClickHouse identically to the reference interpreter", () => {
  for (const [i, c] of cases.slice(0, 60).entries()) {
    const bare = { ...c, steps: [] };
    const verdict = lab.check(bare);
    assert.equal(verdict.kind, "agree", `seed ${i + 1}: ${show(bare)}\n${verdict.kind === "disagree" ? verdict.what : ""}`);
  }
});

test("S2, S3, S4, S5, S11, S12, S14, S15, S19, S21, S24, S25, S26 [property]: generated plans execute identically on ClickHouse and the reference interpreter", () => {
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
  // Statistical kernels checked within tolerance (decision 0041).
  console.log(`statistics compared: ${statistics.compared}, ${statistics.exact} of them exactly; largest difference ${statistics.largest} of their size, against a tolerance of ${STATISTIC_TOLERANCE}`);
  console.log(`known limits let through: ${JSON.stringify(Object.fromEntries(lab.limited))} over ${CASES} cases, ${lab.oldAnalyzerOff ? "on a server with the old analyzer, run with it off" : "where no limit applies"}`);
});

test("S3, S4, S5, S11, S12, S14, S21 [property]: generated statistical and distinct reductions match between ClickHouse and the reference interpreter (decision 0041)", () => {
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

test("S6, S7, S8, S9, S27 [property]: generated multi-stage joins match between ClickHouse and the reference interpreter", () => {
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
  const sent = joins.map(([, c]) => lab.compile(c).compiled.sql);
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

test("L3 [property]: generated plans produce identical results with pass 2 rewrites enabled vs disabled, and invalid pushdowns are caught", () => {
  // Pass 2 moves the predicates of a filter that reads a join into its inputs: the join cases are where it has something to do,
  // and the generator draws a filter after a join half the time, its predicates on one side or both (`joinCase`).
  let rewritten = 0;
  for (const [seed, c] of [...cases.map((one, i) => [i + 1, one] as const), ...joins]) {
    const { frame, compiled } = lab.compile(c);
    if (compiled.sql === frame.sql({ now: REFERENCE_NOW, rewrites: false }).sql) continue;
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
      if (!c) continue;
      // Only run the engine when the wrong rewrite rule actually transformed the plan.
      const frame = frameOf(c);
      if (frame.sql({ now: REFERENCE_NOW }).sql === frame.sql({ now: REFERENCE_NOW, rewrites: false }).sql) continue;
      if (lab.check(c).kind === "disagree") found = seed;
    }
  } finally {
    testing.rules = undefined;
  }
  assert.ok(found !== undefined, `a predicate on the right side moved into the right side of a left join was not found within ${REWRITES_FOUND_WITHIN} join seeds`);
  console.log(`rewritten: ${rewritten} of ${joins.length} join cases; the wrong rewrite found at join seed ${found}`);
});

test("S13, S14, S27 [property]: generated decimal arithmetic, comparisons, reductions, floordiv, and mod match ClickHouse and the reference interpreter (including overflow errors)", () => {
  // The cases above meet a decimal in one column of twenty. These are nothing else (`numericCase`): decimals of each size, integers
  // of each width and sign and floats, the ends of each type among their values, under what decision 0045 lowered.
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "exact arithmetic in 128 bits": /\(toDecimal128\((?:[^()]|\([^()]*\))*\) [-+*] toDecimal128\(/,
    "exact arithmetic in 256 bits, brought back as it is": /toDecimal128\(\(toDecimal256\((?:[^()]|\([^()]*\))*\) [-+*] toDecimal256\(/,
    "exact arithmetic in 256 bits, brought back under a NULL": /toDecimal128\(ifNull\((?:_chdf_x|\(\(toDecimal256\((?:[^()]|\([^()]*\))*\) [-+*] toDecimal256\(), toDecimal256\(0, toUInt8\(\d+\)\)\), toUInt8\(\d+\)\)/,
    "arithmetic with an operand of more than 128 bits, 0 under a NULL": /if\((?:or\()?isNull\([^)]+\).*?, NULL, \((?:toDecimal256\()?if\(/,
    "a quotient by the server's own": /\(toDecimal(128|256)\((?:[^()]|\([^()]*\))*\) \/ nullIf\(/,
    "a quotient by the server's own, brought back under a NULL": /toDecimal128\(ifNull\((?:_chdf_x|\(round\(\(toDecimal256\(), toDecimal256\(0, toUInt8\(\d+\)\)\), toUInt8\(\d+\)\)/,
    "a quotient by divideDecimal": /round\(divideDecimal\(/,
    "floordiv or mod of a signed integer": /(?:intDivOrNull|moduloOrNull)\([^;]*sign\(moduloOrZero\(/,
    "floordiv or mod of an unsigned integer": /(?:toUInt\d+\(moduloOrNull\(|intDivOrNull\(_chdf_\d+\.[^)]+\)(?! - \(sign\())/,
    "floordiv or mod of a float": /floor\((_chdf_x \/ _chdf_y|.* \/ nullIf\()/,
    "decimal compared with integer": /toInt256\((floor|ceil)\(/,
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
    const sql = lab.compile(c).compiled.sql;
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
  for (const [what, n] of Object.entries(held)) assert.ok(n >= CASES / 100, `too few numeric cases (${n}) for ${what}: ${JSON.stringify(held)}`);
  assert.ok(failing >= CASES / 100, `${failing} numeric cases fail with the overflow error`);
  console.log(`numerics compared: ${compared} of ${CASES}, ${failing} of them failing with the overflow error; ${JSON.stringify(held)}`);
});

test("S15, S26 [property]: generated ago() and last() queries evaluated at a fixed timestamp match between ClickHouse and the reference interpreter (#229)", () => {
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const held = { ago: 0, last: 0, now: 0 };
  const backs = new Set<string>();
  for (let seed = 1; seed <= CASES; seed++) {
    const c = timeSample(seed);
    const { frame, compiled } = lab.compile(c);
    const names = compiled.params.map((p) => p.name).filter((name) => /^_chdf_(ago\d+|now)$/.test(name));
    if (!names.length) continue;
    // The relative times are resolved, and none is left for whoever runs the query.
    assert.deepEqual([compiled.relative, compiled.asOf], [[], REFERENCE_NOW], `seed ${seed}`);
    if (names.includes("_chdf_now")) held.now++;
    if (c.steps.some((step) => step.verb === "last")) held.last++;
    if (JSON.stringify(c.steps, (_key, v) => (typeof v === "bigint" ? String(v) : v)).includes('"x":"ago"')) held.ago++;
    for (const relative of frame.sql().relative) backs.add(relative.back.ns);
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

test("known ClickHouse server limits are allowed only where applicable and their minimal reproducers still fail as pinned", () => {
  for (const limit of LIMITS) {
    const frame = frameOf(limit.case);
    const before = lab.limited.get(limit.issue) ?? 0;
    assert.equal(lab.check(limit.case).kind, "agree", limit.issue);
    if (lab.oldAnalyzerOff) {
      assert.equal(lab.limited.get(limit.issue), before + 1, `${limit.issue}: expected limit allowance to trigger and increment counter`);
      assert.throws(() => db.query(frame.sql().sql, wireParams(frame.sql())), /\bCode: 59\b/, `${limit.issue}: ${limit.title}. If this no longer fails, remove the entry from LIMITS and spec §17.`);
    } else {
      // Otherwise the case must agree without triggering any limit allowance.
      assert.equal(lab.limited.get(limit.issue) ?? 0, before, `${limit.issue}: expected no limit allowance where it does not apply`);
    }
  }
});

test("known server limit allowances match only their exact signature and still flag other errors or analyzer-on mismatches", () => {
  // Table with a column named 0 (String) and a timestamp d. Each mutant injects a compiler bug into the SQL.
  const c: Case = { table: "limit_narrow", columns: [["0", "String"], ["n", "Float32"], ["d", "DateTime('UTC')"]], rows: [["a", 1.5, "2026-01-01T00:00:00Z"]], steps: [] };
  const stage = (where: string) => (sql: string) => `SELECT _chdf_1.\`_chdf_a0\` AS \`0\`, _chdf_1.\`_chdf_a1\` AS \`n\`, _chdf_1.\`_chdf_a2\` AS \`d\` FROM (${sql.replace(/AS `0`, (.*) AS `n`, (.*) AS `d` FROM/, "AS `_chdf_a0`, $1 AS `_chdf_a1`, $2 AS `_chdf_a2` FROM")}) AS _chdf_1 WHERE ${where}`;
  const before = lab.limited.get("#162") ?? 0;
  // Filter on timestamp: with analyzer off, error 59 names DateTime instead of column 0's String.
  assert.equal(lab.check(c, stage("_chdf_1.`_chdf_a2`")).kind, "disagree", "error 59 for a different column type must be flagged as disagreement");
  // Constant false filter: with analyzer off error 59 names String, and with analyzer on the query drops the row.
  assert.equal(lab.check(c, stage("(1 = 0)")).kind, "disagree", "query that also fails with analyzer enabled must be flagged as disagreement");
  assert.equal(lab.limited.get("#162") ?? 0, before, "neither mutant should match the #162 limit allowance");
});

test("S13 [property]: overflowing Decimal sums either return the exact result or fail with ClickHouse error 407", () => {
  // Hostile seed 2908: the sum overflows 128 bits, and the empty between() range folds to false without computing the sum.
  // That exact answer is allowed by S13 alongside overflow error 407.
  const folded: Case = { table: "s13_folded", columns: [["x", "Decimal(38, 10)"]], rows: [[MAX38], [MAX38]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["s", { x: "call", method: "sum", on: { x: "col", name: "x" }, args: [] }]] }, { verb: "assign", exprs: [["t", { x: "call", method: "between", on: { x: "col", name: "s" }, args: [{ v: 7 }, { v: 0 }] }]] }, { verb: "select", names: ["t"] }] };
  assert.equal(reference(folded).failure?.code, 407);
  assert.equal(compare([{ t: "false" }], reference(folded, undefined, true)), undefined);
  assert.equal(lab.check(folded).kind, "agree");
  // When the overflowing sum itself is projected, no returned value can be exact: returning a value must disagree.
  const selected: Case = { table: "s13_selected", ...decimalSum(MAX38, MAX38) };
  assert.equal(lab.check(selected).kind, "agree", "expected error 407 overflow");
  const answered = lab.check(selected, () => "SELECT toDecimal128(1, 10) AS m");
  assert.equal(answered.kind, "disagree");
  // Exact evaluation can reach an indeterminate downstream step (e.g. unordered limit over two overflowing groups),
  // so accepts() rejects such cases even though the failing path is determinate.
  const reaching: Case = { table: "s13_open", columns: [["k", "Int8"], ["x", "Decimal(38, 10)"]], rows: [[1, MAX38], [1, MAX38], [2, MAX38], [2, MAX38]], steps: [{ verb: "agg", keys: ["k"], dropNull: false, measures: [["s", { x: "call", method: "sum", on: { x: "col", name: "x" }, args: [] }]] }, { verb: "limit", n: 1, offset: 0 }] };
  assert.deepEqual([reference(reaching).failure?.code, reference(reaching).unspecified, reference(reaching).indeterminate], [407, [], []]);
  assert.deepEqual(reference(reaching, undefined, true).indeterminate, ["limit-arbitrary"]);
  assert.equal(accepts(reaching), false);
});

test("known engine/reference disagreements match pinned patterns until their fixed version and agree afterward", () => {
  const version = lab.engine.version();
  for (const known of KNOWN) {
    assert.ok(known.avoid(known.case), `${known.id}: generator must avoid its own known-disagreement case`);
    const verdict = lab.check(known.case);
    if (stands(known, version)) assert.match(verdict.kind === "disagree" ? verdict.what : verdict.kind, known.what, `${known.id} (${known.rule}): ${known.title}. If they now agree, remove this entry (and generator avoidance) or set its 'until' version (server is ${version}).`);
    // Servers at or past the fixed version must agree cleanly.
    else assert.equal(verdict.kind === "disagree" ? verdict.what : verdict.kind, "agree", `${known.id} (${known.rule}): expected fixed from ${known.until!.join(".")}, running on ${version}`);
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

test("every unspecified or indeterminate category has a minimal reproducer, and nearby well-defined cases remain determinate", () => {
  assert.deepEqual(Object.keys(OPEN).sort(), [...Object.keys(UNSPECIFIED), ...Object.keys(INDETERMINATE)].sort());
  for (const [id, c] of Object.entries(OPEN)) {
    const answer = reference({ table: "open", ...c });
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [id], id);
    assert.ok(!accepts({ table: "open", ...c }), `${id}: generator should skip open case`);
  }
  // Equivalent plans over well-behaved values remain determinate.
  const plain: Case[] = [
    { table: "open", columns: [["a", "Float64"]], rows: [[1.5], [0.5], [1.5]], steps: [{ verb: "sortBy", keys: [{ by: "a" }] }, { verb: "limit", n: 1, offset: 0 }, { verb: "distinct" }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[0.5], [0.25], [3]], steps: measured("sum", "a") },
    { table: "open", columns: [["a", "Int64"]], rows: [[9223372036854775807n], [-1n]], steps: measured("mean", "a") },
    { table: "open", columns: [["a", "Int32"]], rows: [[1], [1]], steps: [{ verb: "limit", n: 1, offset: 0 }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[1e150], [-1e150]], steps: measured("var", "a") },
    { table: "open", columns: [["a", "Int256"], ["d", "Decimal(9, 2)"]], rows: [[10n ** 70n, "1.5"]], steps: [{ verb: "selectAs", exprs: [["m", { x: "call", method: "mul", on: on("a"), args: [on("d")] }]] }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[1e15]], steps: [{ verb: "selectAs", exprs: [["m", one("mod", "a", 1001)]] }] },
    // floordiv over mean (not a decision 0041 statistic) and addition over var (not a step discontinuity) remain determinate.
    { table: "open", columns: [["a", "Float64"]], rows: [[1], [2]], steps: [...measured("mean", "a"), { verb: "assign", exprs: [["w", one("floordiv", "m", 0.5)]] }] },
    { table: "open", columns: [["a", "Float64"]], rows: [[1], [2]], steps: [...measured("var", "a"), { verb: "assign", exprs: [["w", one("add", "m", 0.5)]] }] },
    // Same join with a non-overflowing condition.
    { table: "open", columns: [["k", "Int8"], ["d", "Int128"], ["q", "Decimal(38, 10)"]], rows: [[1, 7n, "1.50"]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "eq", on: on("k"), args: [{ v: 2 }] }] }, { verb: "join", how: "inner", on: ["k"], right: [], where: [{ x: "call", method: "le", on: { x: "call", method: "sub", on: on("d"), args: [on("q")] }, args: [{ v: "3" }] }], nullsEqual: false, expect: "m:m", suffix: "_right" }] },
    // Ties with identical values or irrelevant ties, plus an ewm infinity whose weight stays representable in Float64.
    { table: "open", columns: [["a", "Int32"], ["k", "Int32"]], rows: [[1, 1], [1, 1], [2, 2]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "first", on: on("a"), args: [{ o: { orderBy: "k" } }] }]] }] },
    { table: "open", columns: [["a", "Int32"], ["k", "Int32"]], rows: [[1, 1], [2, 1], [3, 2]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "last", on: on("a"), args: [{ o: { orderBy: "k" } }] }]] }] },
    { table: "open", columns: [["a", "Float64"], ["d", "DateTime('UTC')"]], rows: [[Infinity, "2000-01-01T00:00:00Z"], [1, "2000-01-01T00:16:40Z"]], steps: [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method: "ewm", on: on("a"), args: [{ o: { halflife: "1s", orderBy: "d" } }] }]] }] },
    { table: "open", columns: [["d", "Date"]], rows: [["1970-01-02"]], steps: [{ verb: "selectAs", exprs: [["m", { x: "call", method: "minus", on: on("d"), args: [{ v: "1d" }] }]] }] },
  ];
  for (const c of plain) assert.deepEqual([...reference(c).unspecified, ...reference(c).indeterminate], [], show(c.steps));
});

test("Float64 range-dependent statistics (underflowed variance, infinity in cov, and large co-moments) are classified accurately (decision 0041)", () => {
  const paired = (method: string, a: string, b: string, options?: Record<string, number>): Case["steps"] => [{ verb: "agg", keys: null, dropNull: false, measures: [["m", { x: "call", method, on: on(a), args: [on(b), ...(options ? [{ o: options }] : [])] }]] }];
  const pairs = (rows: Case["rows"], steps: Case["steps"]): Case => ({ table: "open", columns: [["a", "Float64"], ["b", "Float64"]], rows, steps });
  const named: Case[] = [
    // Deviation 2.5e-324 squares to 0 in Float64, so server variance is 0 while covariance is nonzero.
    pairs([[0, -2.25], [5e-324, -7.75]], paired("corr", "a", "b")),
    // Square 2.5e-301 lands in subnormal doubles with reduced precision.
    pairs([[0, 1], [1e-150, 2]], measured("var", "a")),
    // Infinity among multiple covariance pairs gives NaN or Infinity depending on row order (experiment E19, infinity.ts).
    pairs([[3, 3], [1.5, Infinity], [2, 7]], paired("cov", "a", "b", { ddof: 1 })),
    pairs([[3, 3], [1.5, Infinity]], paired("cov", "a", "b", { ddof: 0 })),
  ];
  for (const c of named) {
    assert.deepEqual([...reference(c).unspecified, ...reference(c).indeterminate], ["float-statistic-range"], show(c));
    assert.ok(!accepts(c), `generator should skip ${show(c)}`);
  }
  const decided: (readonly [Case, number])[] = [
    // Single pair with Infinity is always NaN; corr and var are always NaN if any value is infinite.
    [pairs([[1.5, Infinity]], paired("cov", "a", "b", { ddof: 0 })), NaN],
    [pairs([[3, 3], [1.5, Infinity]], paired("corr", "a", "b")), NaN],
    [pairs([[3, 3], [1.5, Infinity]], measured("var", "b")), NaN],
    // Any NaN yields NaN regardless of other values (S3).
    [pairs([[3, NaN], [1.5, Infinity]], paired("cov", "a", "b", { ddof: 1 })), NaN],
    // Spread representable when squared in Float64: two points with correlation -1.
    [pairs([[0, -2.25], [1e-140, -7.75]], paired("corr", "a", "b")), -1],
    // Co-moments are 2^512 each (product 2^1024 overflows Float64), yet self-correlation is 1.
    [{ table: "open", columns: [["a", "Int256"]], rows: [[0n], [0n], [-(2n ** 255n)], [-(2n ** 255n)]], steps: paired("corr", "a", "a") }, 1],
  ];
  for (const [c, m] of decided) {
    const answer = reference(c);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [], show(c));
    assert.ok(Object.is(answer.rows[0]![0], m), `${show(c)}: reference returned ${String(answer.rows[0]![0])}`);
  }
});

const listed = (column: string, list: readonly number[]): Case["steps"] => [{ verb: "selectAs", exprs: [["b", { x: "call", method: "isIn", on: on(column), args: [{ v: list }] }]] }];

/**
 * Minimal reproducers for each resolved result rule from issue #110 (decision 0036).
 * Each case is determinate: the interpreter returns pinned rows, the server agrees, and the generator accepts it.
 * Error-code rejections from #110 are covered in test/bind.test.ts.
 */
/** Largest Decimal(38, 10) value and raw sum boundaries around 128-bit overflow. */
const MAX38 = "9999999999999999999999999999.9999999999";
const decimalSum = (...rows: string[]): Omit<Case, "table"> => ({ columns: [["a", "Decimal(38, 10)"]], rows: rows.map((row) => [row]), steps: measured("sum", "a") });

/** `rows` null means the query must fail with ClickHouse error 407 (S13). */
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

test("resolved #110 semantic edge cases match pinned rows, engine output, and generator acceptance (decision 0036)", () => {
  for (const [id, [rule, c, rows]] of Object.entries(RULED)) {
    const one = { table: `ruled_${Object.keys(RULED).indexOf(id)}`, ...c };
    const answer = reference(one);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [], id);
    if (rows === null) assert.deepEqual(answer.failure?.code, 407, `${id} (${rule}): expected reference failure code 407`);
    else assert.equal(compare(rows as Record<string, string | null>[], answer), undefined, `${id} (${rule}): pinned rows mismatch`);
    assert.equal(lab.check(one).kind, "agree", `${id} (${rule}): engine/reference disagreement`);
    assert.ok(accepts(one), `${id}: generator should accept resolved case`);
  }
  // Ordering a String against an Enum (only possible in a forged IR plan) is rejected by the interpreter (S2).
  const forged = { irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [["b", { kind: "bin", op: "LT", lhs: { kind: "col", name: "s" }, rhs: { kind: "col", name: "e" } }]], source: { kind: "scan", database: "ref", table: "forged", final: false } } } as unknown as Plan;
  assert.throws(() => interpret(forged, new Map([["ref.forged", { columns: [{ name: "s", type: "String" }, { name: "e", type: "Enum8('b' = 1, 'a' = 2)" }], rows: [["b", "a"]] }]])), /String ordered against Enum8/);
  // Signed zero equivalence applies to reductions, not direct selection of -0.
  const reduced = reference({ table: "ruled_zero", columns: [["a", "Float64"]], rows: [[-0], [0]], steps: measured("max", "a") });
  assert.equal(compare([{ m: "0" }], reduced), undefined);
  const kept = reference({ table: "ruled_zero", columns: [["a", "Float64"]], rows: [[-0]], steps: [] });
  assert.match(compare([{ a: "0" }], kept) ?? "", /the reference has the row \("-0"\)/);
});

// ---- the fixtures -----------------------------------------------------------------------------------

/** Converts dogfood fixture JSON rows into canonical reference Table format. */
function fixtureTable(columns: Readonly<Record<string, { readonly text: string }>>, rows: readonly object[]): Table {
  const types = Object.entries(columns).map(([name, type]) => ({ name, type: type.text, ty: parseType(type.text) }));
  const cell = (value: unknown, kind: string): string | null =>
    value === null || value === undefined ? null : kind === "array" ? JSON.stringify(value) : kind === "float" && Object.is(value, -0) ? "-0" : String(value);
  return { columns: types.map(({ name, type }) => ({ name, type })), rows: rows.map((row) => types.map(({ name, ty }) => cell((row as Record<string, unknown>)[name], ty.kind))) };
}

/** Extracts pinned rows after `-- on the fixture:` from a golden SQL file. */
function pinnedRows(id: string): Record<string, string | null>[] | undefined {
  const text = readFileSync(new URL(`../dogfood/golden/${id}.sql`, import.meta.url), "utf8");
  const at = text.indexOf("-- on the fixture:\n");
  if (at < 0) return undefined;
  const [header = "", ...lines] = text.slice(at).split("\n").slice(1).filter((line) => line.startsWith("--   ")).map((line) => line.slice(5));
  if (header === "(no rows)") return [];
  const names = header.split("\t");
  return lines.map((line) => Object.fromEntries(line.split("\t").map((value, i) => [names[i]!, value === "\\N" ? null : value])));
}

test("reference interpreter matches pinned engine output for all dogfood queries without server-only functions", () => {
  const tables = new Map(Object.entries(dogfoodSpec).map(([name, columns]) => [`${DOGFOOD}.${name}`, fixtureTable(columns, fixture[name as keyof typeof fixture])]));
  /** The questions whose answer rests on something the spec leaves open, and on what. */
  const open: Record<string, string[]> = {};
  let answered = 0;
  /** The questions that call a server function, which only the server can evaluate (§5.5): the engine answers them alone. */
  const server = new Set<string>();
  for (const question of questions) {
    const pinned = pinnedRows(question.id);
    if (!pinned) continue;
    const frame = question.frame();
    const plan = JSON.parse(JSON.stringify(frame.toIR())) as Plan;
    if (/"kind":"(call|aggCall|raw|dictGet|geo)"/.test(JSON.stringify(plan))) {
      server.add(question.id);
      continue;
    }
    const bindings = new Map<string, unknown>();
    for (const p of frame.sql({ now: NOW }).params) {
      if (p.name.startsWith("_chdf_")) continue;
      const ty = parseType(p.type);
      bindings.set(p.name, ty.kind === "float" ? Number(p.value) : ty.kind === "bool" ? p.value === "1" || p.value === "true" : p.value);
    }
    // As of the fixture's now, which the report gives every question (§11.3).
    const answer = interpret(plan, tables, bindings, undefined, false, BigInt(Date.parse(NOW)) * 1_000_000n);
    if (question.id === "workflow-collection-and-subquery-summary") {
      // dogfood/report.ts emits canonical ClickHouse array literals (['a','b'], []),
      // while groupUniqArray/stringAgg().distinct() order and any()/anyLast() picks are unspecified (S10, decisions 0177, 0178).
      const parseStrArr = (raw: string | null | undefined): string[] => {
        const s = String(raw ?? "").trim();
        if (s === "[]") return [];
        const inner = s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
        return [...inner.matchAll(/'((?:\\.|[^'\\])*)'/g)].map((m) => m[1]!.replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
      };
      assert.equal(pinned.length, answer.rows.length, question.id);
      const colIdx = (name: string) => answer.columns.findIndex((c) => c.name === name);
      for (let i = 0; i < pinned.length; i++) {
        const p: Record<string, string | null> = pinned[i]!;
        const r = answer.rows[i]!;
        assert.equal(p["workflow"], r[colIdx("workflow")], `${question.id} row ${i} workflow`);
        assert.deepEqual(parseStrArr(p["conclusions"]).sort(), [...(r[colIdx("conclusions")] as string[])].sort(), `${question.id} row ${i} conclusions`);
        assert.deepEqual(parseStrArr(p["uniq_events"]).sort(), [...(r[colIdx("uniq_events")] as string[])].sort(), `${question.id} row ${i} uniq_events`);
        assert.deepEqual(String(p["events_csv"]).split(",").sort(), String(r[colIdx("events_csv")]).split(",").sort(), `${question.id} row ${i} events_csv`);
        assert.equal(p["sample_id"] === null, r[colIdx("sample_id")] === null, `${question.id} row ${i} sample_id nullability`);
        assert.equal(p["sample_last_id"] === null, r[colIdx("sample_last_id")] === null, `${question.id} row ${i} sample_last_id nullability`);
        assert.ok(Math.abs(Number(p["delta_vs_global_s"]) - Number(r[colIdx("delta_vs_global_s")])) < 1e-12, `${question.id} row ${i} delta_vs_global_s`);
      }
      answered++;
      continue;
    }
    assert.equal(compare(pinned, answer), undefined, question.id);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], open[question.id] ?? [], question.id);
    answered++;
  }
  assert.deepEqual([...server], ["opened-weeks", "pull-issue-labels", "ci-final-parametric", "native-geo-h3-and-version-advisories-wave-g2", "geo-subpath-crosswalk-and-wkb-wave-g3"]);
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
    "S14, S24: wide integer with float (decisions/0026)",
    wide.select((r) => ({ k: r.k, add: r.i128.add(r.f64), sub: r.u128.sub(r.f64), mul: r.f32.mul(r.u256), nulls: r.i256n.sub(r.f64n), literal: r.f64.add(lit(2n ** 100n, t.Int128)) })).sortBy("k"),
    [
      { k: "1", add: "1.2676506002282294e30", sub: "3.402823669209385e38", mul: "8.034690221294951e59", nulls: "-4.5", literal: "1.2676506002282294e30" },
      { k: "2", add: "-6.75", sub: "0.75", mul: "-20", nulls: null, literal: "1.2676506002282294e30" },
    ],
  ],
  [
    "S14: pow with wide integers and NULL (decisions/0026)",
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

test("reference interpreter matches engine output and pinned answers across test/engine.test.ts frames", () => {
  const tables = new Map([[`${FIXTURE}.trades`, TRADES], [`${FIXTURE}.wide`, WIDE]]);
  for (const [name, frame, pinned, bind] of FRAMES) {
    const run = bind ? (frame as typeof bound).bind(bind) : (frame as typeof bound);
    const plan = JSON.parse(JSON.stringify(run.toIR())) as Plan;
    const answer = interpret(plan, tables, new Map(Object.entries(bind ?? {})));
    assert.equal(compare(db.run(run), answer), undefined, `${name}: engine mismatch`);
    if (pinned) assert.equal(compare(pinned, answer), undefined, `${name}: pinned answer mismatch`);
    assert.deepEqual([...answer.unspecified, ...answer.indeterminate], [], name);
  }
  // Sanity-check compare() failure reporting for reordered rows, wrong row count, and NULL mismatch.
  const answer = interpret(JSON.parse(JSON.stringify(trades.select("venue").sortBy("venue").toIR())) as Plan, tables);
  assert.equal(compare([{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }, { venue: null }], answer), undefined);
  assert.match(compare([{ venue: "NYSE" }, { venue: "ARCA" }, { venue: null }, { venue: null }], answer) ?? "", /the reference has the row \("ARCA"\) at position 0/);
  assert.match(compare([{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }], answer) ?? "", /3 rows and the reference 4/);
  assert.match(compare([{ venue: "ARCA" }, { venue: "NYSE" }, { venue: null }, { venue: "" }], answer) ?? "", /the reference has the row \(NULL\)/);
});

// ---- laws ------------------------------------------------------------------------------------------------

/** Strips every quoted identifier, parameter slot, and allowed float type literal, leaving only compiler-generated SQL tokens. */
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
const hostileOptions = { names: hostileNames, strings: hostileValues, tablePrefix: "h_" } as const;

test("L8 [property]: generated plans with hostile names and values never splice user input into SQL and round-trip intact", () => {
  db.exec(`CREATE TABLE ${DATABASE}.canary (n UInt8) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DATABASE}.canary VALUES (1)`);
  /** Returns a diagnostic message if SQL contains spliced user text or disagrees with the reference, or undefined if clean. */
  const spliced = (c: Case): string | undefined => {
    const text = lab.compile(c).compiled.sql;
    let left: string;
    try {
      left = skeleton(text);
    } catch (error) {
      return `SQL failed skeleton check: ${String(error)}`;
    }
    // Quoted identifiers must either be user names (never starting with _chdf_) or compiler-defined internal stage aliases (`_chdf_a0`, `_chdf_b1`, decision 0039).
    const names = [...text.matchAll(/`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
    const ours = names.find((name) => name.startsWith("_chdf_") && !(/^_chdf_[ab]\d+$/.test(name) && text.includes(` AS \`${name}\``)));
    if (ours !== undefined) return `unexpected _chdf_ quoted identifier not defined as an internal alias: ${JSON.stringify(ours)}`;
    // Remaining tokens may only be SQL keywords, identifiers, operators, numbers, and lambda arrayMap brackets (decision 0045).
    const stray = /[^A-Za-z0-9_ .,()[\]=<>!*+\-/]/.exec(left);
    if (stray) return `unexpected character outside quoted names and parameter slots: ${JSON.stringify(stray[0])}`;
    const verdict = lab.check(c);
    return verdict.kind === "disagree" ? verdict.what : undefined;
  };
  let names = 0;
  let values = 0;
  const cases = Math.max(60, Math.floor(CASES / 4));
  for (let seed = 1; seed <= cases; seed++) {
    const c = sample(seed, hostileOptions, "hostile");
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
  // Sanity-check skeleton(): spliced string literals and unquoted injection tokens are detected.
  assert.throws(() => skeleton("SELECT a FROM t WHERE x = 'it'"), /a string literal/);
  assert.equal(skeleton("(_chdf_0.`a` IN reinterpret(unhex({p:String}), 'Array(Float32)'))"), "(_chdf_0.N IN reinterpret(unhex(P), T))");
  assert.match(skeleton("SELECT _chdf_0.`a``b` FROM `d`.`t` AS _chdf_0 WHERE _chdf_0.x = 1; DROP TABLE t"), /;/);
  assert.equal(skeleton("SELECT _chdf_0.`x\\`; DROP` AS `{p:String}` FROM `d`.`t` AS _chdf_0 WHERE (_chdf_0.`a` = {p:Enum8('a}' = 1)}) AND reinterpret(unhex({q:String}), 'Float64')"), "SELECT _chdf_0.N AS N FROM N.N AS _chdf_0 WHERE (_chdf_0.N = P) AND reinterpret(unhex(P), T)");
});

test("§10 source map [property]: generated normal, hostile, and join plans produce complete, nested source maps with valid paths and verb indices", () => {
  let entries = 0;
  let plans = 0;
  const hostile = Array.from({ length: Math.max(60, Math.floor(CASES / 4)) }, (_, i) => sample(i + 1, hostileOptions, "hostile"));
  for (const [i, c] of [...cases, ...hostile, ...joins.map(([, one]) => one)].entries()) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    if (faults.length) assert.fail(`case ${i + 1}: ${faults.join("\n")}\n${compiled.sql}\n${show(c)}`);
    entries += compiled.map.length;
    plans++;
  }
  // Include joins: a join sits on the left chain, and its right side is its own chain (decision 0050).
  assert.equal(plans, CASES + hostile.length + joins.length);
  assert.ok(entries > plans * 10, `${entries} entries over ${plans} plans`);
});

/**
 * Independently counts IR nodes and max depth from plain plan JSON to verify src/load.ts (L13).
 */
function measure(plan: Plan): { nodes: number; depth: number } {
  let nodes = 0;
  let depth = 0;
  const visit = (value: unknown, at: number): void => {
    if (Array.isArray(value)) return value.forEach((item) => visit(item, at));
    if (value === null || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    // Sort key wrappers are not nodes; their inner expressions are.
    const counts = typeof node["kind"] === "string";
    const here = counts ? at + 1 : at;
    if (counts) nodes++;
    depth = Math.max(depth, here);
    for (const [key, child] of Object.entries(node)) {
      // Name lists in drop, rename, unique, and notNull count each item as a node, matching src/load.ts.
      if ((node["kind"] === "drop" && key === "names") || (node["kind"] === "rename" && key === "pairs") || (node["kind"] === "unique" && key === "keys") || (node["kind"] === "notNull" && key === "columns")) nodes += (child as unknown[]).length;
      // Relative-time offsets are scalar data, like durations.
      else if (node["kind"] === "relativeTime" && key === "back") continue;
      // Rolling window frame descriptors are not nodes; their orderBy or time column expression is.
      else if (node["kind"] === "roll" && key === "frame") {
        const frame = child as { orderBy?: unknown; on?: unknown };
        visit(frame.orderBy ?? frame.on, here);
      }
      // Among reduction options, only orderBy contains expression nodes; durations/halflife are scalar data.
      else if (key !== "options") visit(child, here);
      else visit((child as { orderBy?: unknown }).orderBy, here);
    }
  };
  visit(plan.root, 0);
  return { nodes, depth };
}

test("L13 [property]: generated plans load within exact maxNodes and maxDepth bounds and fail with E-IR when exceeded by 1", () => {
  const outcome = (bytes: string, maxNodes: number, maxDepth: number): string => {
    try {
      loadPlan(bytes, { mode: "safe", maxNodes, maxDepth });
      return "loaded";
    } catch (error) {
      if (error instanceof ChdfError) return error.code;
      throw error;
    }
  };
  /** Returns a diagnostic if limit enforcement disagrees with measured nodes/depth, or undefined if exact. */
  const unbounded = (c: Case): string | undefined => {
    const plan = planData(c);
    const bytes = JSON.stringify(plan);
    const { nodes, depth } = measure(plan);
    for (const [maxNodes, maxDepth, wanted] of [[nodes, depth, "loaded"], [nodes - 1, depth, "E-IR"], [nodes, depth - 1, "E-IR"], [nodes + 1, depth + 1, "loaded"]] as const) {
      if (maxNodes < 1 || maxDepth < 1) continue;
      const got = outcome(bytes, maxNodes, maxDepth);
      if (got !== wanted) return `plan with ${nodes} nodes and depth ${depth} under maxNodes=${maxNodes}, maxDepth=${maxDepth}: got ${got}, expected ${wanted}`;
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
  assert.ok(most > 30, `largest generated plan has ${most} nodes`);
});

test("§6.1 [fixture]: an assigned comparison returns Bool true/false with no uint8 allowance (#78)", () => {
  const c: Case = { table: "known_bool", columns: [["a", "UInt8"]], rows: [[1], [2]], steps: [{ verb: "selectAs", exprs: [["b", { x: "call", method: "eq", on: { x: "col", name: "a" }, args: [{ v: 1 }] }]] }] };
  assert.equal(lab.check(c).kind, "agree");
  assert.equal(reference(c).columns[0]!.type.kind, "bool");
});

test("S11 [fixture]: rounded-statistic error scale propagates through arithmetic (join seed 4877, #225)", () => {
  // Pinned regression case from #225: count(q - 3) - std(c) over large close values (4294967294..4294967295).
  const seed4877 = joinCase(4877);
  const verdict = lab.check(seed4877);
  assert.equal(verdict.kind, "agree", verdict.kind === "disagree" ? verdict.what : verdict.kind);

  // Explicit +, -, *, /, unary neg over std(x) of large close Float64 values must agree with server Float64 error.
  const stdExpr: X = { x: "call", method: "std", on: { x: "col", name: "c" }, args: [] };
  const arithCase: Case = {
    table: "stat_arith_225",
    columns: [["c", "UInt32"]],
    rows: [[4294967294], [4294967294], [4294967295], [4294967294]],
    steps: [
      {
        verb: "agg",
        keys: null,
        dropNull: false,
        measures: [
          ["s", stdExpr],
          ["sub", { x: "call", method: "sub", on: { x: "count" }, args: [stdExpr] }],
          ["add", { x: "call", method: "add", on: stdExpr, args: [{ v: 10 }] }],
          ["mul", { x: "call", method: "mul", on: stdExpr, args: [{ v: 7 }] }],
          ["div_l", { x: "call", method: "div", on: stdExpr, args: [{ v: 3 }] }],
          ["div_r", { x: "call", method: "div", on: { x: "count" }, args: [stdExpr] }],
          ["neg", { x: "call", method: "neg", on: stdExpr, args: [] }],
        ],
      },
    ],
  };
  const arithVerdict = lab.check(arithCase);
  assert.equal(arithVerdict.kind, "agree", arithVerdict.kind === "disagree" ? arithVerdict.what : arithVerdict.kind);

  // Non-statistic float arithmetic must still be compared strictly (no tolerance leakage).
  const plain: Case = {
    table: "plain_arith_225",
    columns: [["x", "Float64"]],
    rows: [[0.5]],
    steps: [{ verb: "selectAs", exprs: [["y", { x: "call", method: "sub", on: { x: "lit", value: 4, type: "Float64" }, args: [{ x: "col", name: "x" }] }]] }],
  };
  assert.notEqual(compare([{ y: "3.5000000397364315" }], reference(plain)), undefined);
});

test("S11 [fixture]: boundary comparisons/sorts over rounded statistics are marked indeterminate and underNull covers every nullable scalar type (#182)", () => {
  const stdExpr: X = { x: "call", method: "std", on: { x: "col", name: "c" }, args: [] };
  const baseRows = [[4294967294], [4294967294], [4294967295], [4294967294]];
  // Boundary comparison (std = 0.5 within tolerance 3.4e-5 of 0.5) must mark float-statistic-step.
  for (const [label, pred] of [
    ["eq", { x: "call", method: "eq", on: { x: "col", name: "s" }, args: [{ v: 0.5 }] }],
    ["lt", { x: "call", method: "lt", on: { x: "col", name: "s" }, args: [{ v: 0.5 }] }],
    ["between", { x: "call", method: "between", on: { x: "col", name: "s" }, args: [{ v: 0.5 }, { v: 1.0 }] }],
    ["isIn", { x: "call", method: "isIn", on: { x: "col", name: "s" }, args: [{ v: [0.5, 1.0] }] }],
  ] as const) {
    const c: Case = {
      table: `stat_cmp_182_${label}`,
      columns: [["c", "UInt32"]],
      rows: baseRows,
      steps: [
        { verb: "agg", keys: null, dropNull: false, measures: [["s", stdExpr]] },
        { verb: "selectAs", exprs: [["p", pred as X]] },
      ],
    };
    assert.ok(reference(c).indeterminate.includes("float-statistic-step"), `${label}: boundary comparison over std must be indeterminate`);
  }
  // Far-from-boundary comparison (std = 0.5 vs 0.0) stays determinate and agrees with the server.
  const farCase: Case = {
    table: "stat_cmp_182_far",
    columns: [["c", "UInt32"]],
    rows: baseRows,
    steps: [
      { verb: "agg", keys: null, dropNull: false, measures: [["s", stdExpr]] },
      { verb: "selectAs", exprs: [["p", { x: "call", method: "gt", on: { x: "col", name: "s" }, args: [{ v: 0 }] }]] },
    ],
  };
  assert.deepEqual(reference(farCase).indeterminate, []);
  assert.equal(lab.check(farCase).kind, "agree");

  // Sorting two groups whose rounded std values lie within tolerance (0.5 vs 0.50000001) marks float-statistic-step.
  const sortCase: Case = {
    table: "stat_sort_182",
    columns: [["g", "UInt8"], ["c", "Float64"]],
    rows: [
      [1, 4294967294], [1, 4294967294], [1, 4294967295], [1, 4294967294],
      [2, 4294967294], [2, 4294967294], [2, 4294967295.0000005], [2, 4294967294],
    ],
    steps: [
      { verb: "agg", keys: ["g"], dropNull: false, measures: [["s", stdExpr]] },
      { verb: "sortBy", keys: [{ by: "s", dir: "asc", nulls: "last" }] },
    ],
  };
  assert.ok(reference(sortCase).indeterminate.includes("float-statistic-step"), "sortBy over near-equal rounded statistics must be indeterminate");

  // underNull covers every nullable type the generator draws, and a table with NULLs of all of them loads and agrees.
  const nullableTypes = [
    ...TYPES.filter((ty) => parseType(ty).nullable),
    "Nullable(FixedString(4))",
    "Nullable(DateTime64(9, 'UTC'))",
  ];
  for (const typeText of nullableTypes) {
    assert.notEqual(underNull(parseType(typeText)), null, `underNull(${typeText}) must store a non-default value under NULL`);
  }
  const allNulls: Case = {
    table: "under_null_182",
    columns: nullableTypes.map((ty, i) => [`c${i}`, ty] as [string, string]),
    rows: [nullableTypes.map(() => null)],
    steps: [],
  };
  assert.equal(lab.check(allNulls).kind, "agree");
});

test("S25, L13 [fixture]: uncorrelated scalar subquery() matches reference() across 0/1/>1 rows, parameters, windows, and join predicates (§5.1, §8.4, #495)", () => {
  db.exec(`CREATE TABLE ${FIXTURE}.h5_ref_acct (account_no String, period UInt32, balance Int64) ENGINE = Memory`);
  db.exec(`CREATE TABLE ${FIXTURE}.h5_ref_empty (account_no String, period UInt32, balance Int64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${FIXTURE}.h5_ref_acct VALUES ('A1', 202501, 100), ('A1', 202502, 250), ('A2', 202502, 400), ('A3', 202501, 150)`);

  const acct = tableRef(FIXTURE, "h5_ref_acct", { account_no: t.String, period: t.UInt32, balance: t.Int64 });
  const empty = tableRef(FIXTURE, "h5_ref_empty", { account_no: t.String, period: t.UInt32, balance: t.Int64 });
  const refTables = new Map<string, Table>([
    [
      `${FIXTURE}.h5_ref_acct`,
      {
        columns: [{ name: "account_no", type: "String" }, { name: "period", type: "UInt32" }, { name: "balance", type: "Int64" }],
        rows: [["A1", "202501", "100"], ["A1", "202502", "250"], ["A2", "202502", "400"], ["A3", "202501", "150"]],
      },
    ],
    [
      `${FIXTURE}.h5_ref_empty`,
      {
        columns: [{ name: "account_no", type: "String" }, { name: "period", type: "UInt32" }, { name: "balance", type: "Int64" }],
        rows: [],
      },
    ],
  ]);

  const checkParity = (label: string, frame: { sql(): any; toIR(): any }, bindings: Record<string, unknown> = {}) => {
    const serverRows = db.run(frame as never);
    const ans = interpret(frame.toIR() as Plan, refTables, new Map(Object.entries(bindings)));
    const diff = compare(serverRows, ans);
    assert.equal(diff, undefined, `${label}: server vs reference mismatch: ${diff}`);
  };

  // 1. Exact #495 pattern with bound parameter + global max subquery.
  checkParity(
    "exact #495",
    acct
      .filter((r) => [r.period.eq(subquery(acct.agg((x) => ({ m: x.period.max() })))), r.account_no.eq(param("n"))])
      .select("account_no", "period", "balance")
      .bind({ n: "A1" }),
    { n: "A1" },
  );

  // 2. Empty table scalar subquery returns NULL; parameter + param.optional inside subquery.
  checkParity(
    "empty subquery + optional param inside",
    acct
      .assign((r) => ({
        empty_max: subquery(empty.agg((x) => ({ m: x.period.max() }))),
        empty_lim1: subquery(empty.select("account_no").limit(1)),
        inner_bound: subquery(acct.filter((x) => x.account_no.eq(param("sub_a"))).agg((x) => ({ m: x.balance.max() }))),
        inner_opt_omitted: subquery(acct.filter((x) => x.account_no.eq(param.optional("sub_opt"))).agg((x) => ({ m: x.balance.max() }))),
        same_rank_sub: r.balance.add(subquery(acct.agg((x) => ({ m: x.balance.min() }))).fillNull(0)),
      }))
      .bind({ sub_a: "A2" })
      .sortBy("account_no", "period"),
    { sub_a: "A2" },
  );

  // 3. Subquery inside window body, sortBy, and join.where.
  checkParity(
    "window + sortBy + join.where",
    acct
      .select((r) => ({
        account_no: r.account_no,
        period: r.period,
        adj_sum: r.balance.sub(subquery(acct.agg((x) => ({ m: x.balance.min() })))).sum().over({ by: r.account_no }),
      }))
      .sortBy((r) => [r.adj_sum.sub(subquery(acct.agg((x) => ({ m: x.balance.max() })))).desc(), r.account_no.asc(), r.period.asc()]),
  );
  checkParity(
    "join.where with subquery",
    acct
      .select("account_no", "period", "balance")
      .join(acct.select({ r_acct: "account_no", r_period: "period" }), {
        on: { account_no: "r_acct" },
        expect: "m:m",
        where: (_l, r) => r.r_period.eq(subquery(acct.agg((x) => ({ m: x.period.max() })))),
      })
      .sortBy("account_no", "period", "r_period"),
  );

  // 4. Runtime >1 row scalar subquery fails with Code 125 on BOTH ClickHouse and reference(), even on 0 outer rows!
  const oneRowStub = acct.filter((r) => r.period.eq(subquery(acct.sortBy("balance").select("period").limit(1))));
  const multiRowRaw = JSON.parse(canonicalize(oneRowStub.toIR()));
  multiRowRaw.root.predicates[0].rhs.plan.n = 2;
  const loadedMulti = loadPlan(multiRowRaw, { mode: "safe" });
  const refMulti = interpret(loadedMulti, refTables);
  assert.equal(refMulti.failure?.code, 125);
  // Empty outer frame + >1 row scalar subquery also raises Code 125 on ClickHouse and reference().
  const emptyOuterMulti = JSON.parse(canonicalize(empty.filter((r) => r.period.eq(subquery(acct.sortBy("balance").select("period").limit(1)))).toIR()));
  emptyOuterMulti.root.predicates[0].rhs.plan.n = 2;
  const refEmptyOuterMulti = interpret(loadPlan(emptyOuterMulti, { mode: "safe" }), refTables);
  assert.equal(refEmptyOuterMulti.failure?.code, 125);
  assert.throws(
    () => db.query(`SELECT period FROM ${FIXTURE}.h5_ref_empty WHERE period = (SELECT period FROM ${FIXTURE}.h5_ref_acct ORDER BY balance LIMIT 2)`),
    /Code: 125\b/,
  );
});

test("S2, S3, S4, S10 [fixture]: reference() matches ClickHouse across single-float NaN edge cases, composite Array/Map first/last/argMax/argMin, and order-ties (#521)", () => {
  db.exec(`
    CREATE TABLE ${FIXTURE}.h5_ref_521 (
      g Int32,
      ord Int32,
      v Nullable(String),
      k32 Float32,
      k64 Float64,
      kn Nullable(Float64),
      arr Array(Int32),
      mp Map(String, Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${FIXTURE}.h5_ref_521 VALUES
      (1, 1, 'a_nan',     nan,  nan,  nan,  [1, 2], map('a', 1)),
      (1, 2, 'b_ninf',    -inf, -inf, -inf, [3],    map('b', 2)),
      (2, 1, 'a_pinf',    inf,  inf,  inf,  [4],    map('c', 3)),
      (2, 2, 'b_nan',     nan,  nan,  nan,  [5],    map('d', 4)),
      (3, 1, 'only_nan',  -nan, -nan, -nan, [6],    map('e', 5)),
      (4, 1, 'a_nullk',   0,    0,    NULL, [7],    map('f', 6)),
      (4, 2, 'b_nan',     nan,  nan,  nan,  [8],    map('g', 7)),
      (5, 1, NULL,        nan,  nan,  nan,  [9],    map('h', 8)),
      (5, 2, 'ok',        nan,  nan,  nan,  [10],   map('i', 9)),
      (6, 1, 'only_null', 0,    0,    NULL, [11],   map('j', 10)),
      (7, 1, 'tie_a',     nan,  nan,  nan,  [12],   map('k', 11)),
      (7, 2, 'tie_b',     nan,  nan,  nan,  [13],   map('l', 12))
  `);

  const tbl = tableRef(FIXTURE, "h5_ref_521", {
    g: t.Int32,
    ord: t.Int32,
    v: t.Nullable(t.String),
    k32: t.Float32,
    k64: t.Float64,
    kn: t.Nullable(t.Float64),
    arr: t.Array(t.Int32),
    mp: t.Map(t.String, t.Int32),
  }).expect(law.unique("g", "ord"), { assume: true });

  const refTables = new Map<string, Table>([
    [
      `${FIXTURE}.h5_ref_521`,
      {
        columns: [
          { name: "g", type: "Int32" },
          { name: "ord", type: "Int32" },
          { name: "v", type: "Nullable(String)" },
          { name: "k32", type: "Float32" },
          { name: "k64", type: "Float64" },
          { name: "kn", type: "Nullable(Float64)" },
          { name: "arr", type: "Array(Int32)" },
          { name: "mp", type: "Map(String, Int32)" },
        ],
        rows: [
          ["1", "1", "a_nan", "NaN", "NaN", "NaN", '["1","2"]', '[["a","1"]]'],
          ["1", "2", "b_ninf", "-Infinity", "-Infinity", "-Infinity", '["3"]', '[["b","2"]]'],
          ["2", "1", "a_pinf", "Infinity", "Infinity", "Infinity", '["4"]', '[["c","3"]]'],
          ["2", "2", "b_nan", "NaN", "NaN", "NaN", '["5"]', '[["d","4"]]'],
          ["3", "1", "only_nan", "NaN", "NaN", "NaN", '["6"]', '[["e","5"]]'],
          ["4", "1", "a_nullk", "0", "0", null, '["7"]', '[["f","6"]]'],
          ["4", "2", "b_nan", "NaN", "NaN", "NaN", '["8"]', '[["g","7"]]'],
          ["5", "1", null, "NaN", "NaN", "NaN", '["9"]', '[["h","8"]]'],
          ["5", "2", "ok", "NaN", "NaN", "NaN", '["10"]', '[["i","9"]]'],
          ["6", "1", "only_null", "0", "0", null, '["11"]', '[["j","10"]]'],
          ["7", "1", "tie_a", "NaN", "NaN", "NaN", '["12"]', '[["k","11"]]'],
          ["7", "2", "tie_b", "NaN", "NaN", "NaN", '["13"]', '[["l","12"]]'],
        ],
      },
    ],
  ]);

  const checkParity = (label: string, frame: { sql(): any; toIR(): any }) => {
    const serverRows = db.run(frame as never);
    const ans = interpret(frame.toIR() as Plan, refTables);
    const diff = compare(serverRows, ans);
    assert.equal(diff, undefined, `${label}: server vs reference mismatch: ${diff}`);
    return ans;
  };

  // Single-float NaN cases across groupBy().agg() and .where() (groups 1..6 avoid tie_a/tie_b value tie).
  checkParity(
    "single float NaN argMax/argMin",
    tbl
      .filter((r) => r.g.le(6))
      .groupBy("g")
      .agg((r) => ({
        am64: r.v.argMax(r.k64),
        an64: r.v.argMin(r.k64),
        am32: r.v.argMax(r.k32),
        an32: r.v.argMin(r.k32),
        amn: r.v.argMax(r.kn),
        ann: r.v.argMin(r.kn),
        amn_where: r.v.argMax(r.kn).where(r.ord.ge(1)),
      }))
      .sortBy("g"),
  );

  // Single float NaN inside over() and cum() windows.
  checkParity(
    "single float NaN windows",
    tbl
      .filter((r) => r.g.le(6))
      .assign((r) => ({
        w_over_am: r.v.argMax(r.k64).over({ by: r.g }),
        w_over_an: r.v.argMin(r.kn).over({ by: r.g }),
        w_cum_am: r.v.argMax(r.k64).cum({ by: r.g, orderBy: ["g", "ord"] }),
      }))
      .select("g", "ord", "w_over_am", "w_over_an", "w_cum_am")
      .sortBy("g", "ord"),
  );

  // Composite Array & Map first/last/argMax/argMin on non-empty and empty groups return non-nullable []/{}.
  checkParity(
    "composite Array & Map first/last/argMax/argMin",
    tbl
      .filter((r) => r.g.le(3))
      .groupBy("g")
      .agg((r) => ({
        arr_mx: r.arr.argMax(r.ord),
        arr_empty: r.arr.argMax(r.ord).where(r.ord.gt(99)),
        arr_f_empty: r.arr.first({ orderBy: r.ord }).where(r.ord.gt(99)),
        arr_l_nonempty: r.arr.last({ orderBy: r.ord }),
        mp_mn: r.mp.argMin(r.ord),
        mp_empty: r.mp.argMin(r.ord).where(r.ord.gt(99)),
        mp_f_empty: r.mp.first({ orderBy: r.ord }).where(r.ord.gt(99)),
        mp_l_empty: r.mp.last({ orderBy: r.ord }).where(r.ord.gt(99)),
      }))
      .sortBy("g"),
  );

  // All-NaN group with distinct tied values triggers order-ties indeterminacy in reference().
  const tiedAns = interpret(
    tbl
      .filter((r) => r.g.eq(7))
      .groupBy("g")
      .agg((r) => ({ am: r.v.argMax(r.k64), an: r.v.argMin(r.k64) }))
      .toIR() as Plan,
    refTables,
  );
  assert.ok(tiedAns.indeterminate.includes("order-ties"));
});

