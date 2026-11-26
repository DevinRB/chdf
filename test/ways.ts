// Plans for the tests of the canonical form (spec §3.1; L13, L15): the same plan
// written more than one way, and plans drawn by a seeded generator.
//
// This file is also a program, so that a test can ask another process:
//
//   node test/ways.ts build <i>    every case, spelt its i-th way: { case: { bytes, hash, sql } }
//   node test/ways.ts load         the same for { case: bytes } read from stdin, each through loadPlan
//
// Nothing here loads the engine, so a child process starts fast.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { count, param } from "../src/expr.ts";
import { tableRef, type Fr } from "../src/frame.ts";
import { loadPlan } from "../src/load.ts";
import { canonicalize, IR_VERSION, planHash, type Plan } from "../src/plan.ts";
import { compile, type Col } from "../src/sql.ts";
import { t } from "../src/types.ts";

export const orders: Fr = tableRef("shop", "orders", {
  id: t.UInt64,
  customer: t.LowCardinality(t.String),
  status: t.Enum("open", "paid", "void"),
  at: t.DateTime64(3, "UTC"),
  day: t.Date,
  amount: t.Decimal(18, 4),
  weight: t.Float64,
  qty: t.Int32,
  note: t.Nullable(t.String),
  ref: t.UUID,
  ip: t.IPv6,
  "2024": t.Nullable(t.Float64),
});

export const sources: ReadonlyMap<string, readonly Col[]> = new Map([["shop.orders", orders.cols]]);

type Row = Record<string, any>;

/**
 * Each case is one plan, spelt several ways. The spellings differ only in what the canonical
 * form erases (spec §3.1): how a value is written (rules 3 and 4), sugar that expands before
 * a plan exists (rule 7), and defaults written out. They do not differ in the order of verbs,
 * of predicates or of columns: order is in the plan (rule 2), and a different order is a
 * different plan.
 */
export const ways: Readonly<Record<string, readonly (() => Fr)[]>> = {
  "an integer": [() => orders.filter((r: Row) => r.qty.gt(1)), () => orders.filter((r: Row) => r.qty.gt(1n)), () => orders.filter((r: Row) => r.qty.gt(1.0)), () => orders.filter(orders.c["qty"]!.gt(1))],
  "a 64-bit integer": [() => orders.filter((r: Row) => r.id.eq(9007199254740991)), () => orders.filter((r: Row) => r.id.eq(9007199254740991n)), () => orders.filter((r: Row) => r.id.eq(2n ** 53n - 1n))],
  "a decimal": [
    () => orders.filter((r: Row) => r.amount.ge("1.5")),
    () => orders.filter((r: Row) => r.amount.ge("1.50")),
    () => orders.filter((r: Row) => r.amount.ge("01.5000")),
    () => orders.filter((r: Row) => r.amount.ge("1.500000000")),
  ],
  "a whole decimal": [() => orders.filter((r: Row) => r.amount.lt(2)), () => orders.filter((r: Row) => r.amount.lt(2n)), () => orders.filter((r: Row) => r.amount.lt("2")), () => orders.filter((r: Row) => r.amount.lt("2.0"))],
  "decimal zero": [() => orders.filter((r: Row) => r.amount.ne(0)), () => orders.filter((r: Row) => r.amount.ne("-0.00")), () => orders.filter((r: Row) => r.amount.ne("0.0000"))],
  "a float": [() => orders.filter((r: Row) => r.weight.lt(0.1)), () => orders.filter((r: Row) => r.weight.lt(1e-1)), () => orders.filter((r: Row) => r.weight.lt(0.1))],
  "a large float": [() => orders.filter((r: Row) => r.weight.lt(1e21)), () => orders.filter((r: Row) => r.weight.lt(1000000000000000000000))],
  "an instant": [
    () => orders.filter((r: Row) => r.at.ge("2026-01-01T00:00:00Z")),
    () => orders.filter((r: Row) => r.at.ge("2026-01-01T01:00:00+01:00")),
    () => orders.filter((r: Row) => r.at.ge("2025-12-31T19:00:00.000-0500")),
    () => orders.filter((r: Row) => r.at.ge("2026-01-01 00:00Z")),
    () => orders.filter((r: Row) => r.at.ge(new Date(Date.UTC(2026, 0, 1)))),
    () => orders.filter((r: Row) => r.at.ge(new Date("2026-01-01T00:00:00.000Z"))),
  ],
  "a UUID": [() => orders.filter((r: Row) => r.ref.eq("0189ABCD-0000-7000-8000-00000000000F")), () => orders.filter((r: Row) => r.ref.eq("0189abcd-0000-7000-8000-00000000000f"))],
  "an address": [
    () => orders.filter((r: Row) => r.ip.eq("2001:db8::1")),
    () => orders.filter((r: Row) => r.ip.eq("2001:0DB8:0000:0000:0000:0000:0000:0001")),
    () => orders.filter((r: Row) => r.ip.eq("2001:db8:0:0::1")),
  ],
  "a mapped address": [() => orders.filter((r: Row) => r.ip.eq("::ffff:1.2.3.4")), () => orders.filter((r: Row) => r.ip.eq("::FFFF:102:304")), () => orders.filter((r: Row) => r.ip.eq("0:0:0:0:0:ffff:0102:0304"))],
  "a label": [() => orders.filter((r: Row) => r.status.eq("paid")), () => orders.filter((r: Row) => r.status.is.paid), () => orders.filter(orders.col("status").eq(orders.c["status"]!.values!["paid"]))],
  "predicates of one filter": [
    () => orders.filter((r: Row) => [r.qty.gt(1), r.status.is.open]),
    () => orders.filter((r: Row) => r.qty.gt(1), (r: Row) => r.status.is.open),
    () => orders.filter(orders.c["qty"]!.gt(1), orders.c["status"]!.eq("open")),
    () => orders.filter([orders.col("qty").gt(1n)], (r: Row) => [r.status.eq("open")]),
  ],
  "a closed range": [() => orders.filter((r: Row) => r.qty.between(1, 5)), () => orders.filter((r: Row) => r.qty.ge(1).and(r.qty.le(5)))],
  "a half-open range": [
    () => orders.filter((r: Row) => r.day.inRange("2026-01-01", "2026-02-01")),
    () => orders.filter((r: Row) => r.day.ge("2026-01-01").and(r.day.lt("2026-02-01"))),
  ],
  "not NULL": [() => orders.filter((r: Row) => r.note.notNull()), () => orders.filter((r: Row) => r.note.isNull().not())],
  "a list of values": [() => orders.filter((r: Row) => r.qty.isIn([1, 2, 3])), () => orders.filter((r: Row) => r.qty.isIn([1n, 2.0, 3]))],
  "a parameter": [() => orders.filter((r: Row) => r.customer.eq(param("who"))), () => orders.untyped().typed().filter(orders.c["customer"]!.eq(param("who"))), () => orders.pipe((f) => f.filter((r: Row) => r.customer.eq(param("who"))))],
  "a sort": [
    () => orders.sortBy("at"),
    () => orders.sortBy({ by: "at" }),
    () => orders.sortBy({ by: "at", dir: "asc", nulls: "last" }),
    () => orders.sortBy(orders.c["at"]),
    () => orders.sortBy({ by: orders.col("at"), dir: "asc" }),
  ],
  "a limit": [() => orders.limit(5), () => orders.limit(5, {}), () => orders.limit(5, { offset: 0 }), () => orders.limit(5.0, { offset: -0 })],
  "a selection": [() => orders.select("customer", "qty"), () => orders.select((r: Row) => ({ customer: r.customer, qty: r.qty })), () => orders.select(() => ({ customer: orders.col("customer"), qty: orders.col("qty") }))],
  "a group": [
    () => orders.groupBy("customer").agg((r: Row) => ({ n: count(), q: r.qty.sum() })),
    () => orders.groupBy(["customer"]).agg((r: Row) => ({ n: count(), q: r.qty.sum() })),
    () => orders.groupBy(["customer"], { dropNull: false }).agg(() => ({ n: count(), q: orders.c["qty"]!.sum() })),
  ],
  "a median": [() => orders.agg((r: Row) => ({ m: r.weight.median() })), () => orders.agg((r: Row) => ({ m: r.weight.quantile(0.5) })), () => orders.agg((r: Row) => ({ m: r.weight.quantile(5e-1) }))],
  "a filtered reduction": [
    () => orders.agg((r: Row) => ({ paid: r.qty.sum().where(r.status.is.paid).where(r.qty.gt(0)) })),
    () => orders.agg((r: Row) => ({ paid: r.qty.sum().where(r.status.eq("paid").and(r.qty.gt(0n))) })),
  ],
  "value counts": [
    () => orders.valueCounts("customer"),
    () => orders.valueCounts("customer", { order: "count", dropNull: false }),
    () =>
      orders
        .select((r: Row) => ({ value: r.customer }))
        .groupBy("value")
        .agg(() => ({ count: count() }))
        .sortBy({ by: "count", dir: "desc" }, "value"),
  ],
  "distinct values": [() => orders.distinctValues("note", { dropNull: true }), () => orders.filter((r: Row) => r.note.notNull()).select((r: Row) => ({ value: r.note })).distinct().sortBy("value")],
  "verbs that do nothing": [() => orders.distinct(), () => orders.filter().sortBy().drop().rename({}).assign(() => ({})).distinct(), () => orders.bind({}).distinct()],
  "a column named like a number": [() => orders.select("2024", "id").filter((r: Row) => r["2024"].gt(0.5)), () => orders.select((r: Row) => ({ "2024": r["2024"], id: r.id })).filter(orders.col("2024").gt(0.5))],
  "a longer chain": [
    () =>
      orders
        .filter((r: Row) => [r.status.is.paid, r.at.inRange("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z")])
        .assign((r: Row) => ({ total: r.weight.mul(r.qty) }))
        .groupBy("customer")
        .agg((r: Row) => ({ orders: count(), total: r.total.sum(), typical: r.total.median() }))
        .sortBy({ by: "total", dir: "desc" }, "customer")
        .limit(10),
    () =>
      orders
        .filter(orders.c["status"]!.eq("paid"), (r: Row) => r.at.ge(new Date("2026-01-01T00:00:00Z")).and(r.at.lt("2026-02-01T01:00:00+01:00")))
        .assign((r: Row) => ({ total: r.weight.mul(r.qty) }))
        .groupBy(["customer"], { dropNull: false })
        .agg((r: Row) => ({ orders: count(), total: r.total.sum(), typical: r.total.quantile(0.5) }))
        .sortBy({ by: "total", dir: "desc", nulls: "last" }, { by: "customer", dir: "asc" })
        .limit(10, { offset: 0 }),
  ],
};

// ---- generated plans ----------------------------------------------------------------

/** One verb, as data: a plan is replayed from its steps, and a failing plan is shrunk by removing steps. */
export type Step =
  | { readonly verb: "filter"; readonly column: string; readonly test: "eq" | "ne" | "lt" | "ge" | "isNull" | "isIn"; readonly value: unknown }
  | { readonly verb: "sort"; readonly column: string; readonly dir: "asc" | "desc"; readonly nulls: "first" | "last" }
  | { readonly verb: "limit"; readonly n: number; readonly offset: number }
  | { readonly verb: "distinct" }
  | { readonly verb: "assign"; readonly name: string; readonly left: string; readonly right: string }
  | { readonly verb: "select"; readonly names: readonly string[] }
  | { readonly verb: "rename"; readonly from: string; readonly to: string }
  | { readonly verb: "drop"; readonly name: string }
  | { readonly verb: "agg"; readonly keys: readonly string[]; readonly measures: readonly (readonly [name: string, kernel: string, column: string])[] };

/** mulberry32: a small generator with a fixed sequence for each seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const VALUES: Readonly<Record<string, readonly unknown[]>> = {
  int: [0, 1, 7, 100],
  float: [0, 0.5, -0, 0.1, 1e21, -2.5e-7, NaN, Infinity],
  decimal: ["0", "1.5", "-12.0001", 3],
  string: ["", "SPY", "été 日本", "x'; DROP TABLE shop.canary; --", "a\0b", "2024"],
  enum: ["open", "paid", "void"],
  time: ["2026-01-01T00:00:00Z", "1999-12-31T23:59:59.999+05:30", "1969-07-20T20:17:40Z"],
  date: ["2026-01-01", "1970-01-01"],
  uuid: ["0189ABCD-0000-7000-8000-00000000000F"],
  ip: ["::1", "2001:db8::1"],
};
const NAMES = ["a", "b", "total", "2024", "0", "x y", "né", "__proto__", "constructor", "`q`"];

/** A chain of `length` verbs over `orders`, each valid for the frame the ones before it made. */
export function generate(seed: number, length: number): Step[] {
  const next = rng(seed);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const steps: Step[] = [];
  let frame = orders;
  for (let made = 0, tries = 0; made < length && tries < length * 20; tries++) {
    const cols = frame.cols;
    const col = pick(cols);
    const numbers = cols.filter((c) => c.rt.kind === "int" || c.rt.kind === "float");
    const roll = next();
    let step: Step;
    if (roll < 0.3) {
      const values = VALUES[col.rt.kind];
      if (!values) continue;
      const test = pick(["eq", "ne", "lt", "ge", "isNull", "isIn"] as const);
      step = { verb: "filter", column: col.name, test, value: test === "isIn" ? [pick(values), pick(values)] : pick(values) };
    } else if (roll < 0.42) step = { verb: "sort", column: col.name, dir: pick(["asc", "desc"] as const), nulls: pick(["first", "last"] as const) };
    else if (roll < 0.52) step = { verb: "limit", n: Math.floor(next() * 1000), offset: next() < 0.5 ? 0 : Math.floor(next() * 50) };
    else if (roll < 0.57) step = { verb: "distinct" };
    else if (roll < 0.72 && numbers.length) step = { verb: "assign", name: pick(NAMES), left: pick(numbers).name, right: pick(numbers).name };
    else if (roll < 0.8) step = { verb: "select", names: [...new Set([col.name, pick(cols).name, pick(cols).name])] };
    else if (roll < 0.87) step = { verb: "rename", from: col.name, to: pick(NAMES) };
    else if (roll < 0.92 && cols.length > 2) step = { verb: "drop", name: col.name };
    else if (roll < 0.97 && numbers.length) {
      const measured = pick(numbers).name;
      step = { verb: "agg", keys: next() < 0.3 ? [] : [col.name], measures: [[pick(NAMES), "count", ""], [pick(NAMES), pick(["sum", "mean", "min", "max", "nunique", "median"]), measured]] };
    } else continue;
    try {
      frame = apply([step], frame);
    } catch {
      // Not valid here: a duplicate name, an Enum with no order. Draw again.
      continue;
    }
    steps.push(step);
    made++;
  }
  return steps;
}

/** Replays steps. Throws where a step is not valid for the frame it meets, as the verbs do. */
export function apply(steps: readonly Step[], from: Fr = orders): Fr {
  let frame = from;
  for (const step of steps) {
    switch (step.verb) {
      case "filter":
        frame = frame.filter((r: Row) => (step.test === "isNull" ? r[step.column].isNull() : r[step.column][step.test](step.value)));
        break;
      case "sort":
        frame = frame.sortBy({ by: step.column, dir: step.dir, nulls: step.nulls });
        break;
      case "limit":
        frame = frame.limit(step.n, { offset: step.offset });
        break;
      case "distinct":
        frame = frame.distinct();
        break;
      case "assign":
        frame = frame.assign((r: Row) => ({ [step.name]: r[step.left].mul(r[step.right]) }));
        break;
      case "select":
        frame = frame.select(...step.names);
        break;
      case "rename":
        frame = frame.rename(Object.fromEntries([[step.from, step.to]]));
        break;
      case "drop":
        frame = frame.drop(step.name);
        break;
      case "agg":
        frame = frame.groupBy(step.keys).agg((r: Row) => Object.fromEntries(step.measures.map(([name, kernel, column]) => [name, kernel === "count" ? count() : r[column][kernel]()])));
        break;
    }
  }
  return frame;
}

/** What two processes must agree on: the canonical bytes, the hash, and what `sql()` returns. */
export interface Told {
  readonly bytes: string;
  readonly hash: string;
  readonly sql: string;
}

const tell = (plan: Plan, compiled: () => unknown): Told => {
  let sql: string;
  try {
    sql = JSON.stringify(compiled());
  } catch (error) {
    // A plan with an unbound parameter has no SQL yet. That, too, must be the same everywhere.
    sql = String(error);
  }
  return { bytes: canonicalize(plan), hash: planHash(plan), sql };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, which] = process.argv.slice(2);
  const told: Record<string, Told> = {};
  if (mode === "build") {
    for (const [name, spellings] of Object.entries(ways)) {
      const frame = spellings[Number(which) % spellings.length]!();
      told[name] = tell(frame.toIR(), () => frame.sql());
    }
    for (const seed of [1, 2, 3, 4, 5]) {
      const frame = apply(generate(seed, 12));
      told[`generated ${seed}`] = tell(frame.toIR(), () => frame.sql());
    }
  } else if (mode === "load") {
    for (const [name, bytes] of Object.entries(JSON.parse(readFileSync(0, "utf8")) as Record<string, string>)) {
      const plan = loadPlan(bytes, { mode: "safe" });
      told[name] = tell(plan, () => compile(plan.root, sources, new Map()));
    }
  } else throw new Error(`usage: node test/ways.ts build <i> | load, not ${String(mode)} (IR ${IR_VERSION})`);
  process.stdout.write(JSON.stringify(told));
}
