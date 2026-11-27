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
//              that does not exist yet)
//   missing    the contracts name it and nothing is there: a gate failure,
//              because code that type-checks would fail as "not a function"
//
// "Built" is the builder: the member makes its node of the plan, checked and
// typed as far as a builder can. It does not say that `sql()` can lower that
// node yet. Whether a chain compiles and answers is what the ladder of
// queries.ts measures, and compiling what has no lowering refuses by name.
// "Built" is a floor, not a verdict: how well a member works is the business
// of the tests and of the questions in queries.ts.

import * as guideEntry from "../src/guide.ts";
import * as chdf from "../src/index.ts";
import { ChdfError, canonicalize, loadPlan, planHash, tableRef } from "../src/index.ts";
import { surface } from "../tools/surface.ts";
import { model, probe, uses } from "./uses.ts";

export type Status = "built" | "specified" | "missing";
export interface Member {
  readonly group: string;
  readonly name: string;
  readonly status: Status;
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

/** Where to find something that implements each interface. A receiver that refuses makes its members specified. */
const receivers: Record<string, readonly [group: string, receiver: () => unknown]> = {
  Frame: ["Frame verbs", () => probe],
  Grouped: ["Frame verbs", () => probe.groupBy("n")],
  Resampled: ["Frame verbs", () => probe.resample("1d", { on: "ts" })],
  CoreOps: ["Expressions", () => probe.c.n],
  OrderOps: ["Expressions", () => probe.c.n],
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
  Connection: ["Catalog and connection", () => (lib["connect"] as () => unknown)()],
  TableHandle: ["Catalog and connection", () => model.table("probe", "listed")],
  // Results come from a terminal. When a transport exists, these receivers
  // become a frame attached to the embedded engine.
  Table: ["Results", () => offline["collect"]!()],
  Column: ["Results", () => offline["collect"]!()],
  DecimalValue: ["Results", () => offline["collect"]!()],
  InstantValue: ["Results", () => offline["collect"]!()],
  DateValue: ["Results", () => offline["collect"]!()],
  LocalFrame: ["Local frames", () => offline["collect"]!()],
};

/** What the caller supplies, so there is nothing of ours to probe. */
const supplied = new Set(["AnyFrame", "Transport", "FixtureLab", "JoinOptions", "AsofOptions", "ExecOptions"]);
/**
 * Values that belong to another entry point of the package (spec §3.2). One
 * that is built is probed in its own module and listed under its entry point,
 * `guide (chdf/guide)`; the others are specified. The core must not export
 * either kind: what an entry point is for is that the core does not carry it.
 */
const elsewhere: Record<string, { readonly entry: string; readonly group: string; readonly exports?: Record<string, unknown> }> = {
  toLocal: { entry: "chdf/local", group: "Local frames" },
  guide: { entry: "chdf/guide", group: "Types and constructors", exports: guideEntry },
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
    // Everything here is pure (L10), so calling with no arguments is safe: a built
    // member complains about its arguments, a specified one refuses by name.
    if (typeof at === "function") (at as (this: unknown) => unknown).call(receiver);
    return "built";
  } catch (error) {
    return refuses(error) ? "specified" : "built";
  }
}

/** The groups whose members make a part of a plan: for these, not refusing is not yet being built. */
const BUILDERS = new Set(["Frame verbs", "Expressions", "Reductions"]);

/**
 * The use of a member that does not refuse by name: it returns a frame, and the plan of that frame is a
 * permalink. Anything else is a failure of this probe, not a status: a member that neither refuses by
 * name nor builds a plan is a stub, and a stub must not be counted.
 */
function proven(group: string, name: string): Status {
  const use = uses[name];
  if (!use) {
    if (!BUILDERS.has(group)) return "built";
    throw new Error(`${name} does not refuse by name, and dogfood/uses.ts has no use of it. A member counts as built when a real call builds a plan: add its use.`);
  }
  const plan = use().toIR();
  const bytes = canonicalize(plan);
  const back = loadPlan(bytes, { mode: "safe" });
  if (canonicalize(back) !== bytes || planHash(back) !== planHash(plan)) throw new Error(`${name}: the plan its use builds does not load back as itself.`);
  return "built";
}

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
  return {
    members,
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
  if (process.argv.includes("--list")) for (const m of found.members) console.log(`${m.status.padEnd(10)} ${m.name}`);
  if (found.missing.length) {
    console.error(`missing at run time: ${found.missing.join(", ")}`);
    process.exit(1);
  }
}
