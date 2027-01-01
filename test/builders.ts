// The builder surface, and the three laws it has to keep before any SQL exists:
// L1 (a frame is not thenable and building one makes no request), L2 (a column
// namespace is frozen, has no prototype and holds data only) and L10 (nothing
// that is not a terminal needs the network, the clock, randomness, a timer or
// storage).
//
// This file imports nothing but the library and dogfood/uses.ts, and asserts
// with nothing: each check returns what it found wrong, as text. So the same
// checks run under node:test (test/builders.test.ts), in a child process that
// has had the forbidden globals deleted before the library loads, and bundled
// into a browser (tools/browsers.ts).

import * as chdf from "../src/index.ts";
import { ChdfError, aggFn, ago, canonicalize, count, dictGet, fn, law, lit, loadPlan, param, planHash, sql, t, tableRef, when, wireParams, type AnyFrame } from "../src/index.ts";
import { syncMockConnection } from "../src/connect.ts";
import { model, other, probe, snapshot, uses } from "../dogfood/uses.ts";

/** A frame as the implementation makes one: the public type has no `cols`, and a test of L2 needs the order of the columns. */
interface Built extends AnyFrame {
  readonly c: Readonly<Record<string, unknown>>;
  readonly cols: readonly { readonly name: string }[];
}
const built = (frame: AnyFrame): Built => frame as unknown as Built;

/** The two rows a join's callback was handed, kept for L2: they are namespaces too. */
const handed: Readonly<Record<string, unknown>>[] = [];

/**
 * More plans than one a member: every option of the verbs and operators that issue #26 built, written out and
 * left to its default, so that every field `loadPlan` reads is one some plan here carries.
 */
export const more: Readonly<Record<string, () => AnyFrame>> = {
  // A relative time as a date, in a zone (decision 0069).
  "last on a Date, in a zone": () => probe.last("7d", { on: "d", tz: "America/Los_Angeles" }),
  "a join with everything said": () =>
    probe.join(other, {
      on: ["n"],
      how: "inner",
      suffix: "_other",
      nullsEqual: true,
      expect: "m:1",
      validate: true,
      where: (l, r) => {
        handed.push(l as never, r as never);
        return [l.x.lt(r.x), r.y.ne("")];
      },
    }),
  "a join that keeps the later knownAt": () => probe.withRoles({ knownAt: { column: "ts" } }).join(other.withRoles({ knownAt: { column: "ts" } }), { on: "n", how: "left", knownAt: "later" }),
  "a join that keeps the later recordedAt": () => probe.withRoles({ recordedAt: { column: "ts" } }).join(other.withRoles({ recordedAt: { column: "ts" } }), { on: "n", how: "left", recordedAt: "later" }),
  "a semi join": () => probe.join(other, { on: "n", how: "semi" }),
  "an anti join": () => probe.join(other, { on: "n", how: "anti" }),
  "an as-of join with everything said": () =>
    probe.asofJoin(other, { time: ["ts", "ts"], how: "inner", direction: "forward", allowExact: false, tolerance: "5m", tieBreak: "unique", validateMatch: { valid: (r) => r.x.gt(0), as: "status" }, recordedAt: { right: "ts", cutoff: lit("2026-01-01T00:00:00Z", t.DateTime64(3, "UTC")), allowExact: true }, suffix: "_o" }),
  "an as-of join broken by two columns": () => probe.asofJoin(other, { on: ["n"], time: ["ts", "ts"], tieBreak: ["seq", "y"] }),
  "a join of joins": () => probe.join(other.join(other.select("n", "seq").rename({ seq: "again" }), { on: "n" }), { on: "n" }),
  "a union of a union": () => probe.union(probe.union(probe.distinct())).limit(3),
  "buckets of a day on a column with a zone": () => probe.resample("1d", { on: "ts", fill: "zero" }).agg(() => ({ rows: count() })),
  "buckets of a quarter": () => probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" }).resample("1q", { on: "ts", tz: "UTC", fill: "linear" }).agg((r) => ({ last: r.x.last({ orderBy: ["ts", "n"] }) })),
  "buckets filled forward with no cap": () => probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" }).resample([15, "second"], { on: "ts", fill: { policy: "locf" } }).agg((r) => ({ last: r.x.last() })),
  "three laws on one node": () =>
    probe.groupBy("n").agg((r) => ({ s: r.s.min() })).expect(law.unique("n")).expect(law.notNull("s", "n"), { check: true }).expect(law.causal({ granularity: "sequence", allowLookahead: ["s"] }), { assume: true }).expect(law.unique("n")),
  "dual-clock causal law": () =>
    probe.expect(law.causal({ granularity: "time", recordedAsOf: "ts", vintagePolicy: "allowBackfill" }), { assume: true }),
  "every role": () =>
    probe.withRoles({
      entityKeys: ["s", "e"],
      eventTime: "ts",
      tieBreakSeq: "n",
      validInterval: ["ts", "ts"],
      knownAt: { column: "ts", collapsed: true },
      recordedAt: { column: "ts", collapsed: true },
      assumedLag: { kind: "fixed", ns: "1000000000" },
      measures: [
        ["x", { kind: "additive", unit: "shares", currency: "USD", currencyColumn: "s", unitColumn: "s", qualifiedBy: ["e"], unitMultiplier: 100 }],
        ["q", { kind: "ratio", numerator: "x", denominator: "n", scale: 10_000, currencyColumn: "s", unitColumn: "s", qualifiedBy: ["e"], unitMultiplier: 1 }],
        ["n", { kind: "snapshot", entityKey: ["s"], unit: "shares", currency: "USD", currencyColumn: "s", unitColumn: "s", qualifiedBy: ["e"], unitMultiplier: 1 }],
        ["b", { kind: "nonAdditive", reason: "spread", unit: "bps", currency: "USD", currencyColumn: "s", unitColumn: "s", qualifiedBy: ["e"], unitMultiplier: 1 }],
        ["a", { kind: "additive" }],
        ["d", { kind: "none" }],
      ],
      dimensions: [
        ["s", { values: ["new", "filled"], labels: { dictionary: "ref.states", attribute: "name" }, enabled: true }],
        ["e", { enabled: false }],
      ],
      lateness: { kind: "fixed", ns: "60000000000" },
      appendOnly: true,
      uniqueOrder: false,
      uniqueKeys: true,
      concordance: true,
      assumptions: ["model: sample assumption"],
    }),
  "the latest by an expression": () => probe.latestBy({ key: "s", orderBy: probe.c.ts }),
  "reductions with every option left out": () =>
    probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" }).agg((r) => ({ a: r.n.sum(), b: r.s.nunique(), c: r.x.quantile(0.5, { approx: true }), d: r.x.cov(r.n, { ddof: 0 }), e: r.x.ewm({ halflife: { rows: 10 } }), f: r.s.first(), g: r.n.count().where(r.b).distinct(), h: r.x.std({ ddof: 0 }), amx1: r.x.argMax(r.n), amx2: r.x.argMax([r.b, r.n]), amxS: r.x.argMax(r.b.desc(), r.n.asc()), amn1: r.x.argMin(r.n), amn2: r.x.argMin([r.b, r.n]), amnS: r.x.argMin(r.b.asc(), r.n.desc()) })),
  // With no orderBy the order is the event time and the tie-break (S1), which the frame declares.
  "scopes with every option left out": () =>
    probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" }).assign((r) => ({ ahead: r.n.shift(-2), back: r.n.shift(), running: r.n.sum().cum(), share: r.n.sum().over(), beta: r.x.cov(r.n).div(r.n.var()).over({ by: "s" }), change: r.x.diff() })),
  "cases and conversions": () =>
    probe.select((r) => ({
      a: when([[r.b, r.x], [r.n.gt(1), r.x.neg()]], r.q),
      b: when([[r.b, r.s]]),
      c: r.q.fillNull(r.x),
      d: r.s.cast(t.Decimal(18, 4)),
      e: r.x.as(t.Float32),
      f: r.x.floordiv(r.n),
      g: r.x.isNaN().and(r.q.nanToNull().isNull()),
      h: r.m.at("k").fillNull(0),
      i: r.ts.lt(ago([1, "day"])),
      j: lit(1, t.UInt8),
      k: param("k", t.String),
      // A decimal quotient is a node of its own (S13, decisions/0045).
      l: r.s.cast(t.Decimal(18, 4)).div(r.n),
    })),
  "windows with everything said": () =>
    probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" }).assign((r) => ({
      rows: r.x.mean().roll({ rows: 3, orderBy: ["ts", { by: "n", dir: "desc" }], by: ["s"], minPeriods: 2, support: "perLeaf" }),
      time: r.x.cov(r.n).roll({ window: [90, "minute"], on: r.ts, closed: "both", minPeriods: 1 }),
      bare: r.n.count().roll({ rows: 1 }),
      change: r.n.pctChange(),
    })),
  "built-ins with every option": () =>
    probe.select((r) => ({
      a: r.s.str.slice(1),
      padL1: r.s.str.padLeft(4),
      padR1: r.s.str.padRight(4),
      parseFmt: r.s.dt.parse({ format: "%Y-%m-%d %H:%M:%S", type: t.DateTime64(3, "UTC"), tz: "UTC" }),
      co1: r.q.coalesce(0),
      gr1: r.x.greatest(0),
      le1: r.x.least(0),
      k: r.s.bytes.slice(3, 0),
      b: r.ts.dt.floor("1mo", { tz: "UTC" }),
      c: r.ts.dt.floor([15, "minute"]),
      d: r.ts.dt.hour({ tz: "Asia/Kolkata" }),
      e: r.ts.minus("1y"),
      f: r.d.plus("2w"),
      g: r.d.dt.year(),
      h: r.a.arr.map((item) => r.a.arr.map((inner) => inner.add(item)).arr.len()).arr.filter((count) => count.gt(r.n.widen())),
      i: r.m.keys().arr.contains("k"),
      j: r.a.arr.at(0),
      l: r.ts.dt.month({ tz: "UTC" }),
      m: r.ts.dt.day({ tz: "America/New_York" }),
      arrSlice1: r.a.arr.slice(1),
      arrSortDesc: r.a.arr.sort({ dir: "desc" }),
      arrJoin0: r.as.arr.join(),
      jsonKeysPath: r.j.jsonKeys("user"),
    })),
  "a grid given by quantize": () => probe.filter((r) => r.ts.ge(ago("1h"))).cached("10m", { quantize: "30s" }),
  "a grid that is the ttl, under buckets of a month": () => probe.cached("1h").resample("1mo", { on: "ts", tz: "UTC" }).agg(() => ({ rows: count() })),
  "the last day, cached": () => probe.last("1d", { on: "ts" }).cached("15m"),
  "a list for a parameter": () => probe.filter((r) => [r.e.isIn(param("sides")), r.s.isIn(param.optional("names"))]),
  "parameterized string matchers": () => probe.filter((r) => [r.s.str.contains(param("q")), r.s.str.startsWith(param.optional("pre")), r.s.str.endsWith(param("suf")), r.s.str.like(param.optional("pat"))]),
  "a dictionary lookup with default and orNull": () =>
    model.db.probe.listed.select((r) => ({
      def: dictGet("probe.labels", "label", r.n, { default: "missing" }),
      nul: dictGet("probe.labels", "label", r.n, { orNull: true }),
      raw: dictGet("probe.labels", "label", r.n),
    })),
  "a search, in either case": () => probe.distinctValues("s", { search: "ab" }),
  // The escape hatches (§5.5), over the catalog that lists the server's functions: every field of a call, an aggregate call and a fragment.
  "a server function, stated": () => model.db.probe.listed.select((r) => ({ low: fn.lower!(r.s).as(t.String), month: fn.plus!(r.n, 1) })),
  "a server aggregate, with a combinator": () => model.db.probe.listed.groupBy("e").agg((r) => ({ kinds: aggFn.uniqExact!(r.s).as(t.UInt64), some: aggFn.sumIf!(r.n, r.n.gt(1)) })),
  "a parameterized view": () => syncMockConnection(snapshot).view("probe.active", { sym: "SPY", minQty: 10 }),
  "an inline table": () => syncMockConnection(snapshot).inline([{ sym: "SPY", qty: 10 }], { sym: t.String, qty: t.Int64 }),
  "a raw query": () => syncMockConnection(snapshot).query(sql`SELECT 1 AS a`),
  "a dynamic table": () => tableRef("probe", "dynamic").filter(tableRef("probe", "dynamic").col("x").gt(lit(1, t.Int64))),
  "a raw fragment": () => model.db.probe.listed.select((r) => ({ next: sql`${r.n} + ${1}`.as(t.UInt16), alone: sql`1` })),
  "a search of an Enum's labels by an optional parameter": () => probe.valueCounts("e", { search: param.optional("q"), match: "contains", order: "value" }),
  "a search by a parameter, case kept": () => probe.distinctValues("s", { search: param("q"), ignoreCase: false, dropNull: true }),
  "a substring by a parameter, case kept": () => probe.valueCounts("s", { search: param("q"), match: "contains", ignoreCase: false }),
  "names that are not identifiers": () => odd().assign((r) => ({ "2025": r["2024"].add(1) })).rename({ c: "see" } as never).nanToNull(),
  "an explicitly unbranded identifier": () => probe.assign((r) => ({ raw: r.s.unbrand() })),
  "bounded and matched laws": () => probe.expect(law.between("n", 0, 10, { minExclusive: true, maxExclusive: true }), { assume: true }).expect(law.matches("s", "^a"), { check: true }).expect(law.in("s", ["a", "b"]), { check: true }),
  "a cross join with where and inline select": () => probe.crossJoin(other, { where: (l, r) => l.x.lt(r.x), select: { other_y: "y" } }),
  "a full join with inline select": () => probe.fullJoin(other, { on: "n", select: ["y"] }),
  "an as-of join with mapped keys and role-defaulted tieBreak": () =>
    probe.asofJoin(other.withRoles({ eventTime: "ts", tieBreakSeq: "seq" }), { on: { n: "n" }, time: ["ts", "ts"], select: ["y"] }),
  "window spec with rankings and lag/lead default": () => {
    const w = chdf.window({ by: "s", orderBy: ["ts", "n"] });
    return probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" }).assign((r) => ({
      rn: w.rowNumber(),
      rk: chdf.rank({ by: "s", orderBy: "x" }),
      prev: r.n.lag(1, { ...w, default: 0 }),
      next: r.q.lead(1, { ...w, default: 0 }),
    }));
  },
  "Wave 4 sample, centered roll, quantiles, topK, windowFunnel, unpivot, rollup and cube": () =>
    probe
      .sample(0.25, { offset: 0.5 })
      .withRoles({ eventTime: "ts", tieBreakSeq: "n" })
      .assign((r) => ({
        c_row: r.x.mean().roll({ preceding: 1, following: 2, by: "s", orderBy: ["ts", "n"] }),
        c_time: r.x.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "s" }),
      }))
      .groupBy("s", "e")
      .withRollup()
      .agg((r) => ({
        qs: r.x.quantiles([0.5, 0.9], { approx: true }),
        tk: r.s.topK(3, { loadFactor: 4 }),
        wf: chdf.windowFunnel({ window: "1h", on: r.ts, conditions: [r.b, r.x.gt(0)], mode: "strict_once" }),
        wf2: chdf.windowFunnel("1h", r.ts, r.b),
      })),
  "Wave 4 unpivot and cube": () =>
    probe
      .unpivot({ columns: ["x", "q"], nameAs: "metric", valueAs: "val" })
      .groupBy("s", "metric")
      .withCube()
      .agg((r) => ({ total: r.val.sum() })),
  "Wave G2 native geo and H3 builders": () =>
    probe.select((r) => ({
      pt: chdf.geo.point(r.x, r.x),
      h3: chdf.geo.toH3(r.x, r.x, 7),
      dist: chdf.geo.haversineM(r.x, r.x, -122.4, 37.8),
      bbox: chdf.geo.mvtBbox(12, 655, 1583),
    })),
};

/**
 * The names of law L2 as columns, with an integer-like one that is not first (experiments/E1). A record puts
 * `2024` first whatever its author wrote, so the order is given by a `select`, which takes its names in a list.
 */
export const odd = () =>
  tableRef("x", "y", { then: t.String, constructor: t.String, ["__proto__"]: t.String, c: t.String, filter: t.Float64, join: t.String, "http.route": t.String, "2024": t.UInt8, is: t.String }).select(
    "then", "constructor", "__proto__", "c", "filter", "join", "http.route", "2024", "is",
  );

export const frames: Readonly<Record<string, () => AnyFrame>> = { ...uses, ...more };

// ---- L1 -------------------------------------------------------------------------

/** Everything a chain passes through that is not a frame: none of them may be thenable either. */
const stops = (): Record<string, unknown> => ({
  "a grouping": probe.groupBy("s"),
  "a resampling": probe.resample("5m", { on: "ts" }),
  "a column": probe.c.n,
  "a reduction": probe.c.n.sum(),
  "a scoped reduction": probe.c.n.sum().over(),
  "a window spec": chdf.window({ by: "s", orderBy: "ts" }),
  "a placeholder": param("p"),
  "a typed parameter": param("p", t.String),
  "a relative time": ago("1h"),
  "a case": when([[probe.c.b, probe.c.n]]),
  "a dictionary lookup": dictGet("probe.labels", "label", model.db.probe.listed.c.n, { orNull: true }),
  "a law": law.causal(),
  "a type": t.Nullable(t.String),
  "the law constructors": law,
  "the types": t,
  "the geo builders": chdf.geo,
});

/** L1: nothing built is thenable, awaiting it yields it, and no request was made on the way. */
export async function checkL1(): Promise<string[]> {
  const wrong: string[] = [];
  const requests = watch();
  try {
    const things: [string, unknown][] = [...Object.entries(frames).map(([name, make]): [string, unknown] => [name, make()]), ...Object.entries(stops()), ["a frame with a column called then", odd()]];
    for (const [name, thing] of things) {
      if (thing === null || (typeof thing !== "object" && typeof thing !== "function")) wrong.push(`${name}: not built`);
      else if ("then" in thing || (thing as { then?: unknown }).then !== undefined) wrong.push(`${name}: it has a then`);
      else if ((await thing) !== thing) wrong.push(`${name}: awaiting it gave something else`);
    }
    if (typeof (odd().c as Record<string, { eq?: unknown }>)["then"]?.eq !== "function") wrong.push("a column called then is not reachable as c.then");
  } finally {
    requests.stop();
  }
  for (const made of requests.seen) wrong.push(`a request was made: ${made}`);
  return wrong;
}

/** Counts what would be a request, without stopping it: L1 says none is made. */
function watch(): { seen: string[]; stop(): void } {
  const seen: string[] = [];
  const global = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) {
    const real = global[name];
    if (typeof real !== "function") continue;
    saved.set(name, real);
    global[name] = new Proxy(real, { apply: (target, self, args) => (seen.push(name), Reflect.apply(target, self, args) as unknown), construct: (target, args) => (seen.push(name), Reflect.construct(target, args) as object) });
  }
  return { seen, stop: () => saved.forEach((real, name) => (global[name] = real)) };
}

// ---- L2 -------------------------------------------------------------------------

/** What is not a column: the verbs and terminals of a frame, and the accessors of an expression. */
const NOT_COLUMNS = [...Object.getOwnPropertyNames(Object.getPrototypeOf(probe) as object), "c", "cols", "node", "then", "is", "values", "str", "bytes", "dt", "arr", "toString", "valueOf", "hasOwnProperty", "__proto__"];

function namespaceFaults(name: string, c: Readonly<Record<string, unknown>>, columns: readonly string[]): string[] {
  const wrong: string[] = [];
  if (Object.getPrototypeOf(c) !== null) wrong.push(`${name}: the namespace has a prototype`);
  if (!Object.isFrozen(c)) wrong.push(`${name}: the namespace is not frozen`);
  const own = Object.getOwnPropertyDescriptors(c);
  if (Object.getOwnPropertySymbols(c).length) wrong.push(`${name}: the namespace has a symbol`);
  for (const [key, descriptor] of Object.entries(own)) {
    if (!("value" in descriptor) || descriptor.get || descriptor.set || descriptor.writable || descriptor.configurable) wrong.push(`${name}: ${key} is not a frozen data property`);
    if (!Object.isFrozen(descriptor.value)) wrong.push(`${name}: the expression ${key} is not frozen`);
  }
  // The names are the columns and nothing else, whatever order the keys come in.
  if ([...Object.keys(own)].sort().join("\n") !== [...columns].sort().join("\n")) wrong.push(`${name}: the namespace holds ${Object.keys(own).join(", ")} and the columns are ${columns.join(", ")}`);
  for (const verb of NOT_COLUMNS) if (verb in c && !columns.includes(verb)) wrong.push(`${name}: ${verb} is in the namespace and is not a column`);
  return wrong;
}

/** L2: every namespace a builder makes is frozen, has no prototype and holds its columns as data, and nothing else. */
export function checkL2(): string[] {
  const wrong: string[] = [];
  handed.length = 0;
  for (const [name, make] of Object.entries(frames)) {
    const frame = built(make());
    if (!Object.isFrozen(frame)) wrong.push(`${name}: the frame is not frozen`);
    wrong.push(...namespaceFaults(name, frame.c, frame.cols.map((col) => col.name)));
  }
  if (handed.length < 2) wrong.push("no join handed its callback two rows");
  handed.forEach((c, i) => wrong.push(...namespaceFaults(`the ${i % 2 ? "right" : "left"} row of a join`, c, (i % 2 ? built(other) : built(probe)).cols.map((col) => col.name))));

  // A column may be called what a verb is called: the namespace holds the column, and the frame keeps the verb.
  const names = built(odd());
  wrong.push(...namespaceFaults("columns named like verbs", names.c, names.cols.map((col) => col.name)));
  const filtered = built(odd().filter((r) => r.filter.gt(1)).join(odd().select("c", "join"), { on: "c", suffix: "_2" }));
  if (filtered.cols.map((col) => col.name).join() !== "then,constructor,__proto__,c,filter,join,http.route,2024,is,join_2") wrong.push(`columns named like verbs: joined, they are ${filtered.cols.map((col) => col.name).join()}`);

  // A verb that keeps the schema keeps the namespace itself; one that changes it shares every expression it did not change (spec §5.1).
  const plain = probe.select("n", "s");
  const keeps: Record<string, [from: AnyFrame, to: AnyFrame]> = {
    filter: [probe, probe.filter((r) => r.b)],
    sortBy: [probe, probe.sortBy("n")],
    limit: [probe, probe.limit(1)],
    distinct: [probe, probe.distinct()],
    bind: [probe, probe.bind({})],
    expect: [probe, probe.expect(law.notNull("n"))],
    latestBy: [probe, probe.latestBy({ key: "s", orderBy: "ts" })],
    union: [probe, probe.union(probe)],
    "a semi join": [probe, probe.join(other, { on: "n", how: "semi" })],
    "an anti join": [probe, probe.join(other, { on: "n", how: "anti" })],
    "withRoles with no declared values": [probe, probe.withRoles({ eventTime: "ts" })],
    untyped: [probe, probe.untyped()],
    typed: [probe, probe.typed()],
    pipe: [probe, probe.pipe((frame) => frame)],
    "nanToNull where no column is a float": [plain, plain.nanToNull()],
  };
  for (const [verb, [from, to]] of Object.entries(keeps)) if (built(from).c !== built(to).c) wrong.push(`${verb} keeps the schema and did not keep the namespace`);
  const changes: Record<string, [frame: AnyFrame, changed: readonly string[]]> = {
    assign: [probe.assign((r) => ({ x: r.x.gt(1), extra: r.n })), ["x", "extra"]],
    rename: [probe.rename({ n: "renamed" }), ["renamed"]],
    drop: [probe.drop("a"), []],
    // `q` was a nullable float already: a reference to it is what it was.
    nanToNull: [probe.nanToNull(), ["x"]],
    withRoles: [probe.withRoles({ dimensions: [["s", { values: ["a"] }]] }), ["s"]],
    join: [probe.join(other, { on: "n" }), ["ts_right", "seq", "x_right", "y"]],
    asofJoin: [probe.asofJoin(other, { on: "n", time: ["ts", "ts"], tieBreak: "unique" }), ["ts_right", "seq", "x_right", "y"]],
  };
  const before = probe.c as Readonly<Record<string, unknown>>;
  for (const [verb, [frame, changed]] of Object.entries(changes)) {
    const after = built(frame).c;
    if (after === before) wrong.push(`${verb} changes the schema and kept the namespace`);
    for (const key of Object.keys(after)) {
      if (changed.includes(key) ? after[key] === before[key] : after[key] !== before[key]) wrong.push(`${verb}: the expression ${key} was ${changed.includes(key) ? "not rebuilt" : "rebuilt"}`);
    }
  }

  // The order of the columns is `cols`. The keys of `c` are not: an integer-like name comes first there (experiments/E1).
  const order = (frame: AnyFrame): string => built(frame).cols.map((col) => col.name).join();
  const wide = odd();
  if (Object.keys(wide.c)[0] !== "2024") wrong.push("this runtime does not put an integer-like key first, so the check of column order checks nothing");
  const ORDER = "then,constructor,__proto__,c,filter,join,http.route,2024,is";
  const expected: [string, AnyFrame, string][] = [
    ["tableRef", wide, ORDER],
    ["assign", wide.assign((r) => ({ c: r.c, "7": r["2024"], last: r.then })), `${ORDER},7,last`],
    ["rename", wide.rename({ "2024": "year", then: "1" } as never), "1,constructor,__proto__,c,filter,join,http.route,year,is"],
    ["drop", wide.drop("c", "is"), "then,constructor,__proto__,filter,join,http.route,2024"],
    ["select", wide.select("is", "2024", "then"), "is,2024,then"],
    ["nanToNull", wide.nanToNull(), ORDER],
    ["withRoles", wide.withRoles({ dimensions: [["then", { values: ["a"] }]] }), ORDER],
    ["groupBy", wide.groupBy(["then", "2024", "c"]).agg(() => ({ "0": count() })), "then,2024,c,0"],
    ["join", wide.select("then", "2024").join(wide.select("then", "c", "2024").rename({ "2024": "9" }), { on: "then" }), "then,2024,c,9"],
    ["union", wide.union(wide.select("is", "2024", "http.route", "join", "filter", "c", "__proto__", "constructor", "then")), ORDER],
    ["resample", tableRef("x", "z", { "5": t.UInt8, at: t.DateTime("UTC"), "1": t.String }).resample("1h", { on: "at", by: ["5", "1"] }).agg(() => ({ "0": count() })), "at,5,1,0"],
  ];
  for (const [verb, frame, columns] of expected) if (order(frame) !== columns) wrong.push(`${verb}: the columns are ${order(frame)}, not ${columns}`);
  return wrong;
}

// ---- L10 ------------------------------------------------------------------------

/**
 * What a builder must not need (LAWS.md L10): the network, the clock, randomness, timers and storage. Each is
 * replaced by something that says it was touched and throws, for as long as `run` takes, and then put back.
 */
export function withoutEffects(run: () => void): { touched: string[]; unguarded: string[] } {
  const touched: string[] = [];
  const unguarded: string[] = [];
  const undo: (() => void)[] = [];
  const touch = (name: string) => (): never => {
    touched.push(name);
    throw new Error(`${name} was touched`);
  };
  const replace = (owner: object | undefined, key: string, name: string, accessor = false): void => {
    if (owner === undefined || owner === null) return;
    const before = Object.getOwnPropertyDescriptor(owner, key);
    try {
      Object.defineProperty(owner, key, accessor ? { get: touch(name), configurable: true } : { value: touch(name), configurable: true, writable: true });
      undo.push(() => (before ? Object.defineProperty(owner, key, before) : delete (owner as Record<string, unknown>)[key]));
    } catch {
      // This runtime does not let the name be replaced, so nothing here would see it touched.
      unguarded.push(name);
    }
  };
  const global = globalThis as Record<string, unknown>;
  const RealDate = Date;
  // A Date made from a value is arithmetic. One made from nothing reads the clock.
  class Clockless extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) touch("new Date()")();
      super(...(args as [number]));
    }
    static override now = touch("Date.now");
  }
  for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "setTimeout", "setInterval", "setImmediate", "requestAnimationFrame", "requestIdleCallback"]) replace(global, name, name);
  for (const name of ["localStorage", "sessionStorage", "indexedDB", "caches", "cookieStore"]) replace(global, name, name, true);
  replace(Math, "random", "Math.random");
  replace(global["performance"] as object | undefined, "now", "performance.now");
  replace(global["crypto"] as object | undefined, "getRandomValues", "crypto.getRandomValues");
  replace(global["crypto"] as object | undefined, "randomUUID", "crypto.randomUUID");
  replace(global["navigator"] as object | undefined, "sendBeacon", "navigator.sendBeacon");
  global["Date"] = Clockless;
  undo.push(() => (global["Date"] = RealDate));
  try {
    run();
  } finally {
    for (const step of undo.reverse()) step();
  }
  return { touched, unguarded };
}

/** Builders that each need one forbidden thing. The check of L10 is worth what it catches of these. */
export const controls: Readonly<Record<string, () => unknown>> = {
  fetch: () => probe.filter((r) => (void (globalThis as unknown as { fetch(url: string): unknown }).fetch("http://127.0.0.1:9/"), r.b)),
  "Date.now": () => probe.filter((r) => r.ts.lt(new Date(Date.now()))),
  "new Date()": () => probe.filter((r) => r.ts.lt(new Date())),
  "Math.random": () => probe.limit(Math.floor(Math.random() * 10)),
  setTimeout: () => probe.limit((setTimeout(() => undefined, 0), 1)),
  setInterval: () => probe.limit((setInterval(() => undefined, 1e9), 1)),
  localStorage: () => probe.limit(Number((globalThis as unknown as { localStorage: { getItem(key: string): string | null } }).localStorage.getItem("limit") ?? 1)),
  sessionStorage: () => probe.limit(Number((globalThis as unknown as { sessionStorage: { getItem(key: string): string | null } }).sessionStorage.getItem("limit") ?? 1)),
  indexedDB: () => probe.limit((void (globalThis as unknown as { indexedDB: { open(name: string): unknown } }).indexedDB.open("x"), 1)),
};

/** Every public function that returns no Promise, used on every plan here. */
export function exercise(): string[] {
  const wrong: string[] = [];
  for (const [name, make] of Object.entries(frames)) {
    try {
      const frame = built(make());
      const plan = frame.toIR();
      const bytes = canonicalize(plan);
      // A plan this program wrote is read back trusted where it holds what safe mode refuses: a raw fragment (L11).
      const back = loadPlan(bytes, { mode: /"kind":"(raw|rawQuery|call|aggCall)"/.test(bytes) ? "trusted" : "safe" });
      if (canonicalize(back) !== bytes) wrong.push(`${name}: the plan does not load back as itself`);
      if (planHash(back) !== planHash(plan) || planHash(plan).length !== 32) wrong.push(`${name}: the plan does not hash as itself`);
      try {
        // What has a lowering compiles, twice to the same bytes (L15), and what has none refuses by name.
        const compiled = frame.sql();
        if (compiled.sql !== frame.sql().sql || !(compiled.sql.startsWith("SELECT ") || compiled.sql.startsWith("WITH "))) wrong.push(`${name}: sql() is not one text`);
        wireParams(compiled as never);
      } catch (error) {
        if (!(error instanceof ChdfError) || error.code !== "E-CAPABILITY") throw error;
      }
    } catch (error) {
      wrong.push(`${name}: ${String(error)}`);
    }
  }
  // The rest of the surface that is a function and returns no Promise.
  try {
    chdf.build.ident("a column");
    chdf.build.fnName("sum");
    t.Decimal(18, 4);
    t.DateTime64(9, "UTC");
    t.Enum("a", "b");
    t.opaque("JSON");
    lit("2026-01-01T00:00:00Z", t.DateTime("UTC"));
    probe.c.d.inRange("2026-01-01", "2026-02-01");
  } catch (error) {
    wrong.push(`the constructors: ${String(error)}`);
  }
  return wrong;
}

/** L10: with every forbidden thing taken away, the whole builder surface still runs, and a builder that needs one is caught. */
export function checkL10(removed = false): { wrong: string[]; caught: string[]; unguarded: string[] } {
  const wrong: string[] = [];
  const caught: string[] = [];
  // In a process whose globals are already gone there is nothing to replace: a control then fails as a missing name does.
  const guard = removed ? (run: () => void): { touched: string[]; unguarded: string[] } => (run(), { touched: [], unguarded: [] }) : withoutEffects;
  const { touched, unguarded } = guard(() => wrong.push(...exercise()));
  for (const name of touched) wrong.push(`a builder touched ${name}`);
  for (const [name, control] of Object.entries(controls)) {
    let threw = false;
    const seen = guard(() => {
      try {
        control();
      } catch {
        threw = true;
      }
    });
    if (threw && (removed || seen.touched.includes(name))) caught.push(name);
    else if (!seen.unguarded.includes(name)) wrong.push(`the control that needs ${name} was not caught, so this check would not see a builder that needs it`);
  }
  return { wrong, caught, unguarded };
}

/** All three, for a runtime that has no test runner. */
export async function laws(): Promise<{ L1: string[]; L2: string[]; L10: string[]; caught: string[]; unguarded: string[]; frames: number }> {
  const L10 = checkL10();
  return { L1: await checkL1(), L2: checkL2(), L10: L10.wrong, caught: L10.caught, unguarded: L10.unguarded, frames: Object.keys(frames).length };
}
