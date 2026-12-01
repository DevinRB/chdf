// How much of what the contracts specify is built, measured rather than kept
// in a checklist. tools/surface.ts reads the specified surface out of
// spec/contracts.ts; this file asks the running library about each member.
//
//   built      it exists and does not refuse by name. For a constructor, a
//              frame verb, an expression operator or a reduction that is not
//              enough: its use in dogfood/uses.ts, a real call typed by the
//              contracts, must return a frame whose plan loads back from its
//              canonical bytes as the same plan
//   specified  it exists and refuses with E-CAPABILITY (or needs a transport
//              that does not exist yet). Each one names the issue of the
//              package that builds it (WAITS, below), so that nothing the
//              contracts specify is left with nobody to build it
//   missing    the contracts name it and nothing is there: a gate failure,
//              because code that type-checks would fail as "not a function"
//
// "Built" is the builder: the member makes its node of the plan, checked and
// typed as far as a builder can. It does not say that `sql()` can lower that
// node yet. Whether a chain compiles and answers is what the ladder of
// queries.ts measures, and compiling what has no lowering refuses by name.
// "Built" is a floor, not a verdict: how well a member works is the business
// of the tests and of the questions in queries.ts.

import "../src/arrow.ts";
import * as guideEntry from "../src/guide.ts";
import * as chdf from "../src/index.ts";
import { ChdfError, canonicalize, loadPlan, planHash, tableRef } from "../src/index.ts";
import { syncMockConnection } from "../src/connect.ts";
import * as modelEntry from "../src/model.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl } from "../src/result.ts";
import * as sealEntry from "../src/seal.ts";
import * as sealedEntry from "../src/sealed.ts";
import * as sourceEntry from "../src/source.ts";
import { surface } from "../tools/surface.ts";
import { model, probe, snapshot, uses } from "./uses.ts";

export type Status = "built" | "specified" | "missing";
export interface Member {
  readonly group: string;
  readonly name: string;
  readonly status: Status;
  /** For a member that is not built: the issue of the package that builds it, and what the plan calls that package. */
  readonly waits?: { readonly issue: number; readonly package: string };
}
export interface Coverage {
  readonly members: readonly Member[];
  readonly built: number;
  readonly total: number;
  readonly missing: readonly string[];
  readonly groups: readonly { readonly group: string; readonly built: number; readonly total: number }[];
}

const offline = probe as unknown as Record<string, (...args: unknown[]) => unknown>;
const lib = chdf as unknown as Record<string, unknown>;
const mockConn = () => syncMockConnection(snapshot);
const semanticSample = () => modelEntry.createModel(model);
const sealedSample = () =>
  sealedEntry.createSealedClient(
    {
      sealVersion: "0.5",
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
  DynamicAccessors: ["Expressions", () => tableRef("probe", "dynamic").col("x")],
  CommonKernels: ["Reductions", () => probe.c.n],
  OrderKernels: ["Reductions", () => probe.c.n],
  NumericKernels: ["Reductions", () => probe.c.n],
  BoolKernels: ["Reductions", () => probe.c.b],
  AggOps: ["Reductions", () => probe.c.n.sum()],
  TypeSpecs: ["Types and constructors", () => lib["t"]],
  ParamBuilder: ["Types and constructors", () => lib["param"]],
  law: ["Types and constructors", () => lib["law"]],
  Builders: ["Types and constructors", () => lib["build"]],
  Catalog: ["Catalog and connection", () => model],
  Connection: ["Catalog and connection", mockConn],
  TableHandle: ["Catalog and connection", () => model.table("probe", "listed")],
  SemanticModel: ["Catalog and connection", semanticSample],
  SemanticTable: ["Catalog and connection", () => semanticSample().db["probe"]!["listed"]],
  SealedClient: ["Catalog and connection", sealedSample],
  Table: ["Results", sampleTable],
  Column: ["Results", () => sampleTable().col("n")],
  DecimalValue: ["Results", () => new DecimalValueImpl(1234n, 2)],
  InstantValue: ["Results", () => new InstantValueImpl(1_700_000_000_000n, 3, "UTC")],
  DateValue: ["Results", () => new DateValueImpl(20_000)],
  LocalFrame: ["Local frames", () => offline["collect"]!()],
};

/** What the caller supplies, so there is nothing of ours to probe. */
const supplied = new Set(["AnyFrame", "Transport", "FixtureLab", "FilterJoinOptions", "LeftJoinOptions", "JoinOptions", "AsofOptions", "ExecOptions"]);
/**
 * Values that belong to another entry point of the package (spec §3.2). One
 * that is built is probed in its own module and listed under its entry point,
 * `guide (chdf/guide)`; the others are specified. The core must not export
 * either kind: what an entry point is for is that the core does not carry it.
 */
const elsewhere: Record<string, { readonly entry: string; readonly group: string; readonly exports?: Record<string, unknown> }> = {
  toLocal: { entry: "chdf/local", group: "Local frames" },
  guide: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
  toSource: { entry: "chdf/source", group: "Types and constructors", exports: sourceEntry },
  parseSource: { entry: "chdf/source", group: "Types and constructors", exports: sourceEntry },
  createModel: { entry: "chdf/model", group: "Catalog and connection", exports: modelEntry },
  summarize: { entry: "chdf/model", group: "Catalog and connection", exports: modelEntry },
  rollup: { entry: "chdf/model", group: "Catalog and connection", exports: modelEntry },
  validateRequest: { entry: "chdf/model", group: "Catalog and connection", exports: modelEntry },
  fromRequest: { entry: "chdf/model", group: "Catalog and connection", exports: modelEntry },
  semanticOverlay: { entry: "chdf/model", group: "Catalog and connection", exports: modelEntry },
  verifyManifest: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  bindSealedParams: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  createEndpointTransport: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  createSealedClient: { entry: "chdf/sealed", group: "Catalog and connection", exports: sealedEntry },
  seal: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
  pruneHashes: { entry: "chdf/seal", group: "Catalog and connection", exports: sealEntry },
};
/** Namespaces whose members are counted one by one, so the namespace itself is not. */
const namespaces = new Set(["t", "law", "build"]);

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
const WAITS: Waits = [
  // A date's `dt.floor` waits for the rule that says at which instant a date begins, as `resample` and `last` on a date do
  // (spec §5.2). The constructors packs build on arrive with the first pack that needs them, the ts pack.
  [230, "T2", ["DateAccessors.dt.floor"]],
  [236, "R2", ["Frame.checkCausal"]],
  [237, "P2", ["Builders.planOf", "Builders.exprOf", "Builders.frame", "Builders.row", "Builders.agg"]],
  [47, "M3", ["Frame.values", "Frame.describe", "Connection.observe"]],
  [49, "M5", ["toLocal", "LocalFrame.*"]],
];

/** Each member with what it waits for, where it is not built. Throws where the table and the library disagree. */
export function waiting(members: readonly Member[], table: Waits = WAITS): Member[] {
  const unbuilt = new Map(members.filter((m) => m.status !== "built").map((m) => [m.name, m]));
  const waits = new Map<string, { issue: number; package: string }>();
  const wrong: string[] = [];
  for (const [issue, name, listed] of table) {
    for (const entry of listed) {
      const all = entry.endsWith(".*");
      const own = all ? members.filter((m) => m.name.startsWith(entry.slice(0, -1))) : members.filter((m) => m.name === entry);
      if (!own.length) wrong.push(`${entry} is listed as waiting for #${issue}, and the contracts name no such member`);
      for (const member of own) {
        if (member.status === "built") wrong.push(`${member.name} is built, and is still listed as waiting for #${issue}${all ? `: name the members of ${entry.slice(0, -2)} that wait one by one` : ""}`);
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
  "Frame.scalar",
  "Frame.stream",
  "Frame.toArrow",
  "Frame.schema",
  "Frame.estimate",
  "Frame.explain",
  "Frame.values",
  "Frame.describe",
]);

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
  const plan = use().toIR();
  const bytes = canonicalize(plan);
  // A plan with a raw fragment or a server call is the program's own, read back as trusted: safe mode refuses what it holds (L11).
  const back = loadPlan(bytes, { mode: /"kind":"(raw|rawQuery|call|aggCall)"/.test(bytes) ? "trusted" : "safe" });
  if (canonicalize(back) !== bytes || planHash(back) !== planHash(plan)) throw new Error(`${name}: the plan its use builds does not load back as itself.`);
  return "built";
}

/** One member as a line of `dogfood/golden/surface.txt`: what it is, and for one that is not built, who builds it. */
export const line = (m: Member): string => (m.waits ? `${m.status.padEnd(9)} ${m.name.padEnd(28)} ${m.waits.package} #${m.waits.issue}` : `${m.status.padEnd(9)} ${m.name}`);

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
    const group = name === "catalog" || name === "connect" ? "Catalog and connection" : "Types and constructors";
    const value = lib[name];
    if (value === undefined) members.push({ group, name, status: "missing" });
    else if (typeof value === "function") members.push({ group, name, status: status(lib, name) === "built" ? proven(group, name) : "specified" });
    else members.push({ group, name, status: status(value, "anything") === "specified" ? "specified" : "built" });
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
      const found = refused ? "specified" : status(receiver, member);
      members.push({ group, name: `${name}.${member}`, status: found === "built" ? proven(group, `${name}.${member}`) : found });
    }
  }

  const order = [...new Set(Object.values(receivers).map(([group]) => group))];
  const groups = order.map((group) => {
    const own = members.filter((m) => m.group === group);
    return { group, built: own.filter((m) => m.status === "built").length, total: own.length };
  });
  // A member the contracts name and nothing implements is a gate failure of its own, reported by `missing` below.
  const present = members.some((m) => m.status === "missing") ? members : waiting(members);
  return {
    members: present,
    built: members.filter((m) => m.status === "built").length,
    total: members.length,
    missing: members.filter((m) => m.status === "missing").map((m) => m.name),
    groups,
  };
}

if (import.meta.main) {
  const found = coverage();
  for (const { group, built, total } of found.groups) console.log(`${String(built).padStart(4)} / ${String(total).padEnd(4)} ${group}`);
  console.log(`${String(found.built).padStart(4)} / ${String(found.total).padEnd(4)} built`);
  if (process.argv.includes("--list")) for (const m of found.members) console.log(line(m));
  if (found.missing.length) {
    console.error(`missing at run time: ${found.missing.join(", ")}`);
    process.exit(1);
  }
}
