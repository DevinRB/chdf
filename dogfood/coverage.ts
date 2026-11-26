// How much of what the contracts specify is built, measured rather than kept
// in a checklist. tools/surface.ts reads the specified surface out of
// spec/contracts.ts; this file asks the running library about each member.
//
//   built      it exists and does not refuse by name
//   specified  it exists and refuses with E-CAPABILITY (or needs a transport
//              that does not exist yet)
//   missing    the contracts name it and nothing is there: a gate failure,
//              because code that type-checks would fail as "not a function"
//
// "Built" is a floor, not a verdict: how well a member works is the business
// of the tests and of the questions in queries.ts.

import * as guideEntry from "../src/guide.ts";
import * as chdf from "../src/index.ts";
import { ChdfError, t, tableRef } from "../src/index.ts";
import { surface } from "../tools/surface.ts";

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

const probe = tableRef("probe", "probe", {
  n: t.UInt32,
  x: t.Float64,
  b: t.Bool,
  s: t.String,
  ts: t.DateTime64(3, "UTC"),
  m: t.Map(t.String, t.UInt8),
  a: t.Array(t.UInt8),
});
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
  Catalog: ["Catalog and connection", () => (lib["catalog"] as () => unknown)()],
  Connection: ["Catalog and connection", () => (lib["connect"] as () => unknown)()],
  TableHandle: ["Catalog and connection", () => (lib["catalog"] as () => unknown)()],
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
    else if (typeof value === "function") members.push({ group, name, status: status(lib, name) });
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
      members.push({ group, name: `${name}.${member}`, status: refused ? "specified" : status(receiver, member) });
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
