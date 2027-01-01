// How much of what the contracts specify is built, measured rather than kept
// in a checklist. tools/surface.ts reads the specified surface out of
// spec/contracts.ts; this file asks the running library about each member.
//
//   compiles   a plan-building member (constructor, frame verb, expression
//              operator, or reduction) whose use in dogfood/uses.ts round-trips
//              through canonical bytes AND compiles cleanly via `sql()`
//   built      it exists and does not refuse by name. For a plan-building
//              member, its use in dogfood/uses.ts builds a valid plan that
//              round-trips through canonical bytes, but `sql()` still refuses
//              with E-CAPABILITY (waits for a lowering). For non-plan members
//              (results, connections, terminals, codecs), `built` means the
//              runtime member is implemented
//   specified  it exists and refuses with E-CAPABILITY (or needs a transport
//              that does not exist yet). Each one names the issue of the
//              package that builds it (WAITS, below), so that nothing the
//              contracts specify is left with nobody to build it
//   missing    the contracts name it and nothing is there: a gate failure,
//              because code that type-checks would fail as "not a function"
//
// "compiles" and "built" are floors, not verdicts: how well a member works is
// the business of the tests and of the questions in queries.ts.

import type { AnyFrame } from "../spec/contracts.ts";
import * as guideEntry from "../src/guide.ts";
import * as chdf from "../src/index.ts";
import { ChdfError, canonicalize, loadPlan, planHash, tableRef } from "../src/index.ts";
import { syncMockConnection } from "../src/connect.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl } from "../src/result.ts";
import * as sealEntry from "../src/seal.ts";
import * as sealedEntry from "../src/sealed.ts";
import { surface } from "../tools/surface.ts";
import { model, probe, snapshot, uses } from "./uses.ts";

export type Status = "compiles" | "built" | "specified" | "missing";
/** True for members whose runtime implementation exists (`compiles` or `built`). */
export const isBuilt = (s: Status): boolean => s === "compiles" || s === "built";

export interface Member {
  readonly group: string;
  readonly name: string;
  readonly status: Status;
  /** For a member that is not built: the issue of the package that builds it, and what the plan calls that package. */
  readonly waits?: { readonly issue: number; readonly package: string };
}
export interface Coverage {
  readonly members: readonly Member[];
  readonly compiles: number;
  readonly built: number;
  readonly total: number;
  readonly missing: readonly string[];
  readonly groups: readonly { readonly group: string; readonly compiles: number; readonly built: number; readonly total: number }[];
}

const lib = chdf as unknown as Record<string, unknown>;
const mockConn = () => syncMockConnection(snapshot);
const semanticSample = () => chdf.createModel(model);
const sealedSample = () =>
  sealedEntry.createSealedClient(
    {
      sealVersion: "1.0",
      target: "handlers",
      queries: [
        {
          hash: "0".repeat(64),
          planHash: "probe",
          alias: "probe",
          compilerVersion: "0.0.0",
          parameters: [],
          columns: [{ name: "n", type: "Int32" }],
          route: `/q/${"0".repeat(64)}`,
        },
      ],
    },
    { url: "https://example.invalid" },
  );
const sampleTable = () =>
  new TableImpl(
    1,
    [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }],
    { queryId: "probe", planHash: "probe", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } },
  );

/** Where to find something that implements each interface. A receiver that refuses makes its members specified. */
const receivers: Record<string, readonly [group: string, receiver: () => unknown]> = {
  Frame: ["Frame verbs", () => mockConn().attach(probe)],
  Grouped: ["Frame verbs", () => probe.groupBy("n")],
  Resampled: ["Frame verbs", () => probe.resample("1d", { on: "ts" })],
  CoreOps: ["Expressions", () => probe.c.n],
  OrderOps: ["Expressions", () => probe.c.n],
  SortOps: ["Expressions", () => probe.c.n],
  NumericOps: ["Expressions", () => probe.c.n],
  FloatOps: ["Expressions", () => probe.c.x],
  BoolOps: ["Expressions", () => probe.c.b],
  StringAccessors: ["Expressions", () => probe.c.s],
  TimeAccessors: ["Expressions", () => probe.c.ts],
  DateAccessors: ["Expressions", () => probe.c.d],
  MapAccessors: ["Expressions", () => probe.c.m],
  ArrayAccessors: ["Expressions", () => probe.c.a],
  JsonAccessors: ["Expressions", () => probe.c.j],
  TupleAccessors: ["Expressions", () => probe.c.tup],
  DynamicAccessors: ["Expressions", () => tableRef("probe", "dynamic").col("x")],
  CommonKernels: ["Reductions", () => probe.c.n],
  OrderKernels: ["Reductions", () => probe.c.n],
  NumericKernels: ["Reductions", () => probe.c.n],
  BoolKernels: ["Reductions", () => probe.c.b],
  StringKernels: ["Reductions", () => probe.c.s],
  AggOps: ["Reductions", () => probe.c.n.sum()],
  TypeSpecs: ["Types and constructors", () => lib["t"]],
  TypeSpec: ["Types and constructors", () => chdf.t.Int64],
  CompiledQuery: ["Types and constructors", () => probe.limit(1).sql()],
  ParamBuilder: ["Types and constructors", () => lib["param"]],
  WindowSpec: ["Types and constructors", () => chdf.window({ by: "s" })],
  law: ["Types and constructors", () => lib["law"]],
  Builders: ["Types and constructors", () => lib["build"]],
  GeoBuilders: ["Types and constructors", () => lib["geo"]],
  ts: ["Types and constructors", () => lib["ts"]],
  exact: ["Types and constructors", () => lib["exact"]],
  cols: ["Types and constructors", () => lib["cols"]],
  ColsNamespace: ["Types and constructors", () => lib["cols"]],
  Catalog: ["Catalog and connection", () => model],
  Connection: ["Catalog and connection", mockConn],
  CacheHandle: ["Catalog and connection", () => mockConn().cache],
  TableHandle: ["Catalog and connection", () => model.table("probe", "listed")],
  SemanticModel: ["Catalog and connection", semanticSample],
  SemanticTable: ["Catalog and connection", () => semanticSample().db["probe"]!["listed"]],
  SealedClient: ["Catalog and connection", sealedSample],
  Table: ["Results", sampleTable],
  Column: ["Results", () => sampleTable().col("n")],
  DecimalValue: ["Results", () => new DecimalValueImpl(1234n, 2)],
  InstantValue: ["Results", () => new InstantValueImpl(1_700_000_000_000n, 3, "UTC")],
  DateValue: ["Results", () => new DateValueImpl(20_000)],
  LocalFrame: ["Local frames", () => chdf.toLocal(sampleTable() as never)],
  LocalGrouped: ["Local frames", () => chdf.toLocal(sampleTable() as never).groupBy("n")],
};

/** What the caller supplies, so there is nothing of ours to probe. */
const supplied = new Set(["AnyFrame", "AnyTable", "Transport", "FixtureLab", "FilterJoinOptions", "LeftJoinOptions", "FullJoinOptions", "CrossJoinOptions", "JoinOptions", "LocalFilterJoinOptions", "LocalLeftJoinOptions", "LocalFullJoinOptions", "LocalCrossJoinOptions", "LocalJoinOptions", "JoinLocalOptions", "ExternalTablePart", "ExternalTableOptions", "ExternalTable", "AsofOptions", "ExecOptions", "ConnectOptions", "ConnectUrlOptions", "ConnectFromEnvOptions", "RetryOptions", "SealedHandlerOptions", "SealedQueryRunner", "SealedQueryOptionsExtras", "SealedQueryOptions", "SealedInfiniteQueryConfig", "SealedTypedInfiniteQueryConfig", "SealedInfiniteQueryOptions", "SealedResource", "StandardSchemaV1Issue", "StandardJsonSchemaOptions", "StandardJsonSchemaV1Props", "StandardSchemaV1Props", "StandardSchemaV1", "StandardJSONSchemaV1", "ChdfStandardSchema", "FromStandardSchemaSpecOptions", "InsertCellError", "QuarantinedRow", "DeadLetterSink", "InsertCheckRule", "ColSelector", "NestSpec", "PluginContext", "ConnectionPlugin", "CamelCasePluginOptions", "TenantRlsPluginOptions"]);
/**
 * Values that belong to another entry point of the package (spec §3.2, decision 0097).
 * One that is built is probed in its own module and listed under its entry point,
 * `guide (chdf/guide)`; the others are specified. The core must not export
 * either kind: what an entry point is for is that the core does not carry it.
 */
const elsewhere: Record<string, { readonly entry: string; readonly group: string; readonly exports?: Record<string, unknown> }> = {
  guide: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
  functionDocs: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
  lookupDoc: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
  searchDocs: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
  help: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
  migrateManifest: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  verifyManifest: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  canonicalManifestPayload: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  signManifest: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  verifyManifestSignature: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  signManifestAsync: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  verifyManifestSignatureAsync: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  bindSealedParams: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  createEndpointTransport: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  createSealedClient: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  createSealedHandler: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  seal: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
  pruneHashes: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
  synthesizeMv: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
  synthesizeBackfill: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
  sealedTypesOf: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
};
/** Namespaces whose members are counted one by one, so the namespace itself is not. */
const namespaces = new Set(["t", "law", "build", "geo", "ts", "exact"]);

const refuses = (error: unknown): boolean => error instanceof ChdfError && (error.code === "E-CAPABILITY" || error.code === "E-OFFLINE");

function status(receiver: unknown, path: string): Status {
  let at = receiver;
  try {
    for (const key of path.split(".")) {
      if (at === null || (typeof at !== "object" && typeof at !== "function") || !(key in at)) return "missing";
      at = (at as Record<string, unknown>)[key];
    }
    // Everything non-Promise here is pure (L10), and terminals run against a mock transport that does no I/O:
    // a built member returns (or complains about arguments), while a specified one refuses by name.
    if (typeof at === "function") {
      const ret = (at as (this: unknown) => unknown).call(receiver);
      if (ret instanceof Promise) ret.catch(() => {});
    }
    return "built";
  } catch (error) {
    return refuses(error) ? "specified" : "built";
  }
}

/**
 * For every member that is not built, the issue of the package that builds it (decision 0046). Read from the
 * plan, from decisions 0025 and 0028, and from the issues themselves. `Interface.*` is every member of an
 * interface none of whose members is built.
 *
 * The probe holds this table both ways. A member that is not built and has no row fails it: whoever specifies
 * a member says who builds it. A row whose member is built, or is nothing the contracts name, fails it too: the
 * pull request that builds a member takes its row out. Whether the issue is still open is the status report's
 * to say, from the repository: a member that waits for a closed issue was left behind.
 */
export type Waits = readonly (readonly [issue: number, name: string, members: readonly string[]])[];
const WAITS: Waits = [];

/** Each member with what it waits for, where it is not built. Throws where the table and the library disagree. */
export function waiting(members: readonly Member[], table: Waits = WAITS): Member[] {
  const unbuilt = new Map(members.filter((m) => !isBuilt(m.status)).map((m) => [m.name, m]));
  const waits = new Map<string, { issue: number; package: string }>();
  const wrong: string[] = [];
  for (const [issue, name, listed] of table) {
    for (const entry of listed) {
      const all = entry.endsWith(".*");
      const own = all ? members.filter((m) => m.name.startsWith(entry.slice(0, -1))) : members.filter((m) => m.name === entry);
      if (!own.length) wrong.push(`${entry} is listed as waiting for #${issue}, and the contracts name no such member`);
      for (const member of own) {
        if (isBuilt(member.status)) wrong.push(`${member.name} is built, and is still listed as waiting for #${issue}${all ? `: name the members of ${entry.slice(0, -2)} that wait one by one` : ""}`);
        else if (waits.has(member.name)) wrong.push(`${member.name} is listed as waiting for #${waits.get(member.name)!.issue} and for #${issue}`);
        else waits.set(member.name, { issue, package: name });
      }
    }
  }
  for (const name of unbuilt.keys()) if (!waits.has(name)) wrong.push(`${name} is not built, and nothing says which package builds it`);
  if (wrong.length) throw new Error(`dogfood/coverage.ts, WAITS:\n  ${wrong.join("\n  ")}`);
  return members.map((member) => (waits.has(member.name) ? { ...member, waits: waits.get(member.name)! } : member));
}

/** The groups whose members make a part of a plan: for these, not refusing is not yet being built. */
const BUILDERS = new Set(["Frame verbs", "Expressions", "Reductions"]);

/** Attached-frame execution terminals: they run a plan rather than building a plan node. */
const TERMINALS = new Set([
  "Frame.collect",
  "Frame.head",
  "Frame.show",
  "Frame.one",
  "Frame.maybeOne",
  "Frame.scalar",
  "Frame.exists",
  "Frame.count",
  "Frame.stream",
  "Frame.toArrow",
  "Frame.schema",
  "Frame.estimate",
  "Frame.explain",
  "Frame.values",
  "Frame.describe",
]);

/** Fixed anchor timestamp used when probing whether a plan-building member's use compiles via `sql()`. */
const PROBE_NOW = "2026-10-05T00:00:00Z";

/**
 * Verifies one use of a plan-building member: its plan must round-trip through canonical bytes with the same
 * `planHash`. Then probes `sql()`: returns `"compiles"` when `sql()` succeeds, or `"built"` when `sql()` refuses
 * with `E-CAPABILITY` (meaning the builder exists, but its SQL lowering is still pending; #150). Any other error
 * is rethrown so compiler bugs fail the probe rather than silently downgrading to `"built"`.
 */
export function probeUse(use: () => AnyFrame, name: string): "compiles" | "built" {
  const frame = use();
  const plan = frame.toIR();
  const bytes = canonicalize(plan);
  // A plan with a raw fragment or a server call is the program's own, read back as trusted: safe mode refuses what it holds (L11).
  const back = loadPlan(bytes, { mode: /"kind":"(raw|rawQuery|call|aggCall)"/.test(bytes) ? "trusted" : "safe" });
  if (canonicalize(back) !== bytes || planHash(back) !== planHash(plan)) throw new Error(`${name}: the plan its use builds does not load back as itself.`);
  try {
    (frame as unknown as { sql(options?: { now?: string }): unknown }).sql({ now: PROBE_NOW });
    return "compiles";
  } catch (error) {
    if (error instanceof ChdfError && error.code === "E-CAPABILITY") return "built";
    throw error;
  }
}

/**
 * The use of a member that does not refuse by name: it returns a frame, and the plan of that frame is a
 * permalink. Anything else is a failure of this probe, not a status: a member that neither refuses by
 * name nor builds a plan is a stub, and a stub must not be counted.
 */
function proven(group: string, name: string): Status {
  const use = uses[name];
  if (!use) {
    if (!BUILDERS.has(group) || TERMINALS.has(name)) return "built";
    throw new Error(`${name} does not refuse by name, and dogfood/uses.ts has no use of it. A member counts as built when a real call builds a plan: add its use.`);
  }
  return probeUse(use, name);
}

/** One member as a line of `dogfood/golden/surface.txt`: what it is, and for one that is not built, who builds it. */
export const line = (m: Member): string => (m.waits ? `${m.status.padEnd(9)} ${m.name.padEnd(28)} ${m.waits.package} #${m.waits.issue}` : `${m.status.padEnd(9)} ${m.name}`);

const MODEL_EXPORTS = new Set(["createModel", "summarize", "rollup", "validateRequest", "safeValidateRequest", "fromRequest", "semanticOverlay"]);

export function coverage(): Coverage {
  const specified = surface();
  const members: Member[] = [];

  for (const name of specified.values) {
    if (namespaces.has(name)) continue;
    const other = elsewhere[name];
    if (other) {
      if (name in lib) throw new Error(`${name} belongs to the entry point ${other.entry} (spec §3.2), and src/index.ts exports it.`);
      if (other.exports) members.push({ group: other.group, name: `${name} (${other.entry})`, status: status(other.exports, name) });
      else members.push({ group: other.group, name, status: "specified" });
      continue;
    }
    const group =
      name === "toLocal"
        ? "Local frames"
        : name === "catalog" || name === "connect" || name === "connectFromEnv" || MODEL_EXPORTS.has(name)
          ? "Catalog and connection"
          : "Types and constructors";
    const value = lib[name];
    if (value === undefined) members.push({ group, name, status: "missing" });
    else if (typeof value === "function") members.push({ group, name, status: status(lib, name) === "built" ? proven(group, name) : "specified" });
    else members.push({ group, name, status: status(value, "anything") === "specified" ? "specified" : proven(group, name) });
  }

  for (const name of specified.callable) {
    if (supplied.has(name)) continue;
    const found = receivers[name];
    if (!found) throw new Error(`dogfood/coverage.ts has no receiver for the interface ${name}. Add one, or list it as supplied.`);
    const [group, make] = found;
    let receiver: unknown;
    let refused = false;
    try {
      receiver = make();
    } catch (error) {
      if (!refuses(error)) throw error;
      refused = true;
    }
    for (const member of specified.interfaces[name] ?? []) {
      const full = `${name}.${member}`;
      if (full === "CompiledQuery.schema") continue;
      const memberReceiver =
        full === "TypeSpec.suggested"
          ? chdf.t.Hint("a")
          : full === "TypeSpec.brand"
            ? chdf.t.Brand("x")
            : full === "CompiledQuery.asOf"
              ? probe.limit(1).sql({ now: PROBE_NOW })
              : full === "CompiledQuery.externalTables"
                ? probe.joinLocal([{ n: 1, tag: "a" }], "n").sql()
                : receiver;
      const found = refused ? "specified" : status(memberReceiver, member);
      members.push({ group, name: full, status: found === "built" ? proven(group, full) : found });
    }
  }

  const order = [...new Set(Object.values(receivers).map(([group]) => group))];
  const groups = order.map((group) => {
    const own = members.filter((m) => m.group === group);
    return {
      group,
      compiles: own.filter((m) => m.status === "compiles").length,
      built: own.filter((m) => isBuilt(m.status)).length,
      total: own.length,
    };
  });
  // A member the contracts name and nothing implements is a gate failure of its own, reported by `missing` below.
  const present = members.some((m) => m.status === "missing") ? members : waiting(members);
  return {
    members: present,
    compiles: members.filter((m) => m.status === "compiles").length,
    built: members.filter((m) => isBuilt(m.status)).length,
    total: members.length,
    missing: members.filter((m) => m.status === "missing").map((m) => m.name),
    groups,
  };
}

if (import.meta.main) {
  const found = coverage();
  for (const { group, compiles, built, total } of found.groups) {
    const note = compiles > 0 ? ` (${compiles} compiles)` : "";
    console.log(`${String(built).padStart(4)} / ${String(total).padEnd(4)} ${group}${note}`);
  }
  console.log(`${String(found.built).padStart(4)} / ${String(found.total).padEnd(4)} built (${found.compiles} compiles)`);
  if (process.argv.includes("--list")) for (const m of found.members) console.log(line(m));
  if (found.missing.length) {
    console.error(`missing at run time: ${found.missing.join(", ")}`);
    process.exit(1);
  }
}
