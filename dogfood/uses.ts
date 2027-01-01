// One use of every member that is built: a real call through the public surface,
// typed by the contracts, that returns a frame.
//
// This is what "built" means in dogfood/golden/surface.txt. coverage.ts counts a
// verb or an operator as built when its use here returns a frame whose plan
// loads back from its canonical bytes as the same plan; a member with no use is
// counted only if it refuses by name. A stub that throws something else, or
// returns something that is not a plan, cannot count.
//
// It imports nothing but the library, so the same table runs in a browser
// (tools/browsers.ts) and with the network, the clock, randomness, timers and
// storage taken away (test/builders.ts, L10).

import { aggFn, ago, agoDate, all, any, asc, build, catalog, coalesce, concat, concatWs, count, cumeDist, denseRank, desc, dictGet, expr, fn, greatest, law, least, lit, now, nthValue, ntile, param, percentRank, rank, rolesOf, rowNumber, sql, subquery, t, tableRef, when, where, window, windowFunnel, type AnyFrame, type CatalogSnapshot, type ColType, type TEnum, type TInt, type TStr, type Typed } from "../src/index.ts";

export const probe = tableRef("probe", "probe", {
  n: t.UInt32,
  x: t.Float64,
  q: t.Nullable(t.Float64),
  b: t.Bool,
  s: t.String,
  e: t.Enum("up", "down"),
  ts: t.DateTime64(3, "UTC"),
  d: t.Date,
  m: t.Map(t.String, t.UInt8),
  a: t.Array(t.UInt8),
  as: t.Array(t.String),
  aa: t.Array(t.Array(t.UInt8)),
  j: t.JSON,
  tup: t.Tuple({ id: t.UInt32, label: t.String }),
});

/** Something to join: it shares `n`, `ts` and `x` with the probe. */
export const other = tableRef("probe", "other", { n: t.UInt32, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, x: t.Float64, y: t.String });

const keys = { sorting: false, primary: false, partition: false, sampling: false };

/** A snapshot as `chdf pull` writes one: a table with a closed domain, a declared list and a column with neither. */
export const snapshot: CatalogSnapshot = {
  snapshotVersion: "0.5",
  serverVersion: "26.8.1.1",
  pulledAt: "2026-11-26T00:00:00Z",
  catalogVersion: "1f23c7610d4b95a13298fd56945196a0",
  tables: [
    {
      database: "probe",
      table: "listed",
      engine: "Memory",
      sortingKey: [],
      primaryKey: [],
      columns: [
        { name: "e", position: 1, typeText: "Enum8('up' = 1, 'down' = 2)", dtype: { kind: "enum", bits: 8, members: [["up", 1], ["down", 2]] }, keys, domain: { list: { standing: "closed", sources: ["type"], values: [{ value: "up" }, { value: "down" }] } } },
        { name: "s", position: 2, typeText: "String", dtype: { kind: "string" }, keys, domain: { list: { standing: "declared", sources: ["constraint"], values: [{ value: "a" }, { value: "b" }] } } },
        { name: "n", position: 3, typeText: "UInt8", dtype: { kind: "int", bits: 8, signed: false }, keys, domain: {} },
      ],
      constraints: [{ name: "s_known", kind: "check", expression: "s IN ('a', 'b')", recognised: true }],
      roles: { inferred: { dimensions: [["e", {}]] }, annotated: {} },
    },
  ],
  dictionaries: [
    {
      database: "probe",
      name: "labels",
      keys: [["n", "UInt64"]],
      attributes: [["label", "String"]],
    },
  ],
  // A few of what the server lists, for `fn` and `aggFn` to be checked against (§5.5).
  functions: { scalar: ["lower", "toYYYYMM", "plus"], aggregate: ["sum", "uniqExact", "argMax"], combinators: ["If", "OrNull"] } as never,
};

/** Its static types, as `chdf pull` writes them beside it (spec §4.6). */
export type Listed = { probe: { listed: { readonly e: ColType<TEnum<"up" | "down">, false>; readonly s: ColType<TStr<"a" | "b">, false>; readonly n: ColType<TInt<8, false>, false> } } };

/** The data model of that snapshot, offline. */
export const model = catalog<Listed>(snapshot);

type R = typeof probe.c;

/** The member in a selected column, in a predicate, and in a measure. */
const column = (build: (r: R) => Typed<"row">) => (): AnyFrame => probe.select((r) => ({ v: build(r) }));
const criterion = (build: (r: R) => Typed<"row", any, boolean>) => (): AnyFrame => probe.filter((r) => build(r) as never);
const measure = (build: (r: R) => Typed<"agg">) => (): AnyFrame => probe.agg((r) => ({ v: build(r) }));
/**
 * The probe, with what an order needs (S1): an event time, and a law that no two rows share it, taken on trust. What
 * depends on the order of rows is used on this frame, as a caller would.
 */
const sequenced = probe.withRoles({ eventTime: "ts" }).expect(law.unique("ts"), { assume: true });
const inOrder = (build: (r: R) => Typed<"row">) => (): AnyFrame => sequenced.select((r) => ({ v: build(r) }));
const inOrderMeasure = (build: (r: R) => Typed<"agg">) => (): AnyFrame => sequenced.agg((r) => ({ v: build(r) }));

export const uses: Readonly<Record<string, () => AnyFrame>> = {
  // ---- constructors ---------------------------------------------------------
  tableRef: () => tableRef("probe", "third", { n: t.UInt8 }),
  window: column((r) => r.n.sum().over(window({ by: "s" }))),
  "WindowSpec.rowNumber": inOrder(() => window({ by: "s" }).rowNumber()),
  "WindowSpec.rank": column(() => window({ by: "s", orderBy: desc("x") }).rank()),
  "WindowSpec.denseRank": column(() => window({ by: "e", orderBy: ["s", "n"] }).denseRank()),
  "WindowSpec.ntile": inOrder(() => window({ by: "e", orderBy: ["ts", "n"] }).ntile(4)),
  "WindowSpec.percentRank": column(() => window({ by: "e", orderBy: "x" }).percentRank()),
  "WindowSpec.cumeDist": column(() => window({ by: "e", orderBy: "x" }).cumeDist()),
  "WindowSpec.nthValue": inOrder((r) => window({ by: "e", orderBy: "ts" }).nthValue(r.n, 2)),
  // The ranks, under over: rowNumber, ntile, and nthValue need a total order; rank, denseRank, percentRank, and cumeDist are tie-invariant.
  rowNumber: inOrder(() => rowNumber().over({ by: "s" })),
  rank: column(() => rank({ orderBy: [{ by: "x", dir: "desc", nulls: "first" }] }).over()),
  denseRank: column(() => denseRank({ orderBy: ["s", "n"] }).over({ by: "e" })),
  ntile: inOrder(() => ntile(4, { orderBy: ["ts", "n"] }).over({ by: "e" })),
  percentRank: column(() => percentRank({ orderBy: "x" }).over({ by: "e" })),
  cumeDist: column(() => cumeDist({ orderBy: "x" }).over({ by: "e" })),
  nthValue: inOrder((r) => nthValue(r.n, 2, { orderBy: "ts" }).over({ by: "e" })),
  asc: () => probe.sortBy(asc("n")),
  desc: () => probe.sortBy(desc("n", { nulls: "first" })),
  catalog: () => catalog<Listed>(snapshot).db.probe.listed.filter((r) => [r.e.is.up, r.s.is.a]),
  // The roles of a plan as data are the roles of the chain that wrote it: here the dimension the snapshot infers for `e`.
  rolesOf: () => {
    const frame = model.db.probe.listed.select("e", "n");
    rolesOf(frame.toIR(), snapshot);
    return frame;
  },
  // More roles over the snapshot's: the sum of a column declared additive is an additive measure of the result.
  // The escape hatches (§5.5): a server function chdf does not list, an aggregate, and a raw fragment, each opaque until stated.
  fn: () => model.db.probe.listed.select((r) => ({ low: fn.lower!(r.s).as(t.String) })),
  aggFn: () => model.db.probe.listed.groupBy("e").agg((r) => ({ kinds: aggFn.uniqExact!(r.s).as(t.UInt64) })),
  sql: () => model.db.probe.listed.select((r) => ({ next: sql`${r.n} + 1`.as(t.UInt16) })),
  "Catalog.info": () => {
    model.info();
    return model.db.probe.listed.limit(1);
  },
  "Catalog.annotate": () => model.annotate([{ database: "probe", table: "listed", roles: { measures: [["n", { kind: "additive", unit: "items" }]] } }]).db.probe.listed.groupBy("e").agg((r) => ({ total: r.n.sum() })),
  count: measure(() => count()),
  windowFunnel: measure((r) => windowFunnel("1h", r.ts, r.b, r.n.gt(0))),
  lit: criterion((r) => r.x.lt(lit(1.5, t.Float64))),
  param: criterion((r) => r.n.eq(param("n"))),
  "ParamBuilder.optional": criterion((r) => r.n.eq(param.optional("n"))),
  ago: criterion((r) => r.ts.ge(ago("1h"))),
  agoDate: criterion((r) => r.d.ge(agoDate("7d", { tz: "UTC" }))),
  now: criterion((r) => r.ts.lt(now())),
  when: column((r) => when(r.n.gt(1), r.s, "few")),
  all: criterion((r) => all(r.b, r.n.gt(1), undefined)),
  any: criterion((r) => any(r.b, r.n.gt(1), undefined)),
  concat: column((r) => concat("#", r.n, "-", r.s)),
  concatWs: () => probe.select((r) => ({ one: concatWs("-", r.s), two: concatWs("-", r.s, r.n) })),
  dictGet: () => model.db.probe.listed.select((r) => ({ label: dictGet("probe.labels", "label", r.n, { orNull: true }) })),
  coalesce: column((r) => coalesce(r.q, r.x, 0)),
  greatest: column((r) => greatest(r.x, r.n, 0)),
  least: column((r) => least(r.x, r.n, 100)),
  subquery: criterion((r) => r.n.eq(subquery(probe.agg((p) => ({ m: p.n.max() })))).and(r.n.isIn(probe.select("n")))),
  // Formula surface (spec §5.4, decisions 0059, 0081): reductions inside expr and predicate-typed where.
  expr: () => probe.groupBy("s").agg({ v: expr`sum(n) / count()` }),
  where: () => probe.filter(where`n > 1 and str.lower(s) = 'a'`),
  "law.unique": () => probe.expect(law.unique("n", "s"), { assume: true }),
  "law.notNull": () => probe.expect(law.notNull("n")),
  "law.between": () => probe.expect(law.between("n", 0, 10), { check: true }),
  "law.in": () => probe.expect(law.in("s", ["a", "b"]), { check: true }),
  "law.matches": () => probe.expect(law.matches("s", "^a"), { check: true }),
  "law.causal": () => probe.expect(law.causal(), { check: true }),
  "Builders.planOf": () => build.frame(build.planOf(probe.filter((r) => r.n.gt(1))), probe),
  "Builders.exprOf": () => probe.filter((r) => build.row(build.exprOf(r.n.gt(1)), t.Bool)),
  "Builders.frame": () => build.frame({ kind: "limit", source: build.planOf(probe), n: 5, offset: 0 }, probe),
  "Builders.row": () => probe.select((r) => ({ v: build.row(build.exprOf(r.n.add(1)), t.UInt32) })),
  "Builders.agg": () => probe.agg((r) => ({ v: build.agg(build.exprOf(r.n.sum()), t.UInt64) })),

  // ---- frames -----------------------------------------------------------------
  "Frame.c": () => probe.filter(probe.c.n.gt(1)),
  "Frame.col": () => probe.filter(probe.col("n").gt(1)),
  "Frame.filter": () => probe.filter((r) => [r.b, r.n.gt(1)]),
  "Frame.qualify": () => probe.qualify((r) => [r.b, r.n.gt(1)]),
  "Frame.select": () => probe.select("n", { doubled: (r) => r.n.mul(2) }),
  "Frame.selectMatching": () => probe.selectMatching(/^(n|s)$/),
  "Frame.drop": () => probe.drop("a", "m"),
  "Frame.dropMatching": () => probe.dropMatching(/^a/),
  "Frame.rename": () => probe.rename({ n: "count" }),
  "Frame.renameWith": () => probe.renameWith({ prefix: "p_" }),
  "Frame.assign": () => probe.assign((r) => ({ twice: r.n.mul(2) })),
  "Frame.assignEach": () => probe.assignEach(["x", "q"], (c) => c.round(2)),
  "Frame.fillNull": () => probe.fillNull({ q: 0 }),
  "Frame.dropNull": () => probe.dropNull("q"),
  "Frame.cast": () => probe.cast({ n: t.Float64 }),
  "Frame.explode": () => probe.explode("a", { as: "el", outer: true }),
  "Frame.unpivot": () => probe.unpivot({ columns: ["x", "q"], nameAs: "metric", valueAs: "val" }),
  "Frame.sortBy": () => probe.sortBy("s", { by: "n", dir: "desc", nulls: "first" }),
  "Frame.limit": () => probe.limit(10, { offset: 5 }),
  "Frame.limitBy": () => probe.sortBy("ts", "n").limitBy(2, { by: "s", offset: 1 }),
  "Frame.topN": () => probe.topN(2, desc("x"), { by: "s", ties: true }),
  "Frame.dedup": () => probe.sortBy("ts", "n").dedup(["s"]),
  "Frame.distinct": () => probe.distinct(),
  "Frame.distinctValues": () => probe.distinctValues("s", { dropNull: true }),
  "Frame.valueCounts": () => probe.valueCounts("s"),
  "Frame.countBy": () => probe.countBy("s", "e"),
  "Frame.nanToNull": () => probe.nanToNull(),
  "Frame.groupBy": () => probe.groupBy("s", { day: (r) => r.ts.dt.floor("1d") }, { dropNull: true }).agg(() => ({ rows: count() })),
  "Grouped.agg": () => probe.groupBy("s").agg((r) => ({ total: r.n.sum() })),
  "Grouped.count": () => probe.groupBy("s").count("rows"),
  "Grouped.withTotals": () => probe.groupBy("s").withTotals().agg((r) => ({ total: r.n.sum() })),
  "Grouped.withRollup": () => probe.groupBy("s", "e").withRollup().agg((r) => ({ total: r.n.sum() })),
  "Grouped.withCube": () => probe.groupBy("s", "e").withCube().agg((r) => ({ total: r.n.sum() })),
  "Frame.agg": () => probe.agg((r) => ({ total: r.n.sum() })),
  "Frame.withTotals": () => probe.groupBy("s").agg((r) => ({ total: r.n.sum() })).withTotals(),
  "Frame.pivot": () => probe.pivot({ by: "s", on: "e", total: true }),
  "Frame.nest": () => probe.nest("items", { by: "s", select: ["n", "x"] }),
  "Frame.resample": () => probe.withRoles({ eventTime: "ts" }).resample("5m").agg(() => ({ rows: count() })),
  "Resampled.agg": () => probe.resample("1mo", { on: "ts", by: ["s"], tz: "Europe/Paris", label: "right", fill: { policy: "locf", stalenessCap: "1d" } }).agg((r) => ({ total: r.n.sum() })),
  "Frame.join": () => probe.join(other, { on: "n", where: (l, r) => l.x.lt(r.x) }),
  "Frame.leftJoin": () => probe.leftJoin(other, { on: "n", expect: "m:1" }),
  "Frame.fullJoin": () => probe.fullJoin(other, { on: "n" }),
  "Frame.crossJoin": () => probe.crossJoin(other, { where: (l, r) => l.x.lt(r.x) }),
  "Frame.semiJoin": () => probe.semiJoin(other, { on: "n" }),
  "Frame.antiJoin": () => probe.antiJoin(other, { on: "n" }),
  "Frame.joinLocal": () => probe.joinLocal([{ n: 1, tag: "a" }], "n"),
  "Frame.asofJoin": () => probe.asofJoin(other, { on: "n", time: ["ts", "ts"], tieBreak: "seq" }),
  "Frame.union": () => probe.union(probe.filter((r) => r.b), probe.limit(1)),
  "Frame.unionByName": () => probe.unionByName(probe.filter((r) => r.b), { allowMissing: false }),
  "Frame.latestBy": () => probe.latestBy({ key: ["s", "e"], orderBy: ["ts", { by: "n", dir: "desc" }] }),
  "Frame.pipe": () => probe.pipe((frame) => frame.limit(1)),
  "Frame.final": () => probe.final(),
  "Frame.sample": () => probe.sample(0.1, { offset: 0.2 }),
  "Frame.tap": () => probe.tap((frame) => { frame.info(); }),
  "Frame.untyped": () => probe.untyped(),
  "Frame.typed": () => probe.typed<{ n: { dtype: { t: "any" }; nullable: boolean } }>(),
  "Frame.bind": () => probe.filter((r) => r.n.gt(param("least"))).bind({ least: 1 }),
  "Frame.expect": () => probe.groupBy("s").agg(() => ({ rows: count() })).expect(law.unique("s")),
  "Frame.withRoles": () => probe.withRoles({ entityKeys: ["s"], eventTime: "ts", dimensions: [["s", { values: ["a", "b"] }]], identifiers: [["s", { scheme: "sample" }]] }),
  // What a frame says its columns mean, and what a verb on the way could not keep (L12).
  // A law the grouping proves, and one taken on trust: the ledger has both, the second as an assumption.
  "Frame.ledger": () => {
    const frame = probe.groupBy(["s"]).agg((r) => ({ total: r.n.sum() })).expect(law.unique("s")).expect(law.notNull("total"), { assume: true });
    frame.ledger();
    return frame;
  },
  "Frame.roles": () => {
    const frame = probe.withRoles({ entityKeys: ["s"], eventTime: "ts", measures: [["n", { kind: "additive" }]] }).groupBy(["s", "ts"]).agg((r) => ({ total: r.n.sum() }));
    frame.roles();
    return frame;
  },
  // What each column of a chain is and where it came from: a key passed through a grouping keeps its catalog column (§4.4).
  "Frame.info": () => {
    const frame = model.db.probe.listed.groupBy("e").agg(() => ({ rows: count() }));
    frame.info();
    return frame;
  },
  "Frame.checkCausal": () => {
    const frame = probe.withRoles({ entityKeys: ["s"], eventTime: "ts", tieBreakSeq: "n" }).assign((r) => ({ total: r.n.sum().cum({ by: "s" }) }));
    frame.checkCausal();
    return frame;
  },
  "Frame.sql": () => {
    const frame = probe.limit(1);
    frame.sql();
    return frame;
  },
  "Frame.insertInto": () => {
    const frame = probe.select("n", "s");
    frame.insertInto({ database: "probe", table: "target" });
    return frame;
  },
  // A value outside a declared list compiles, and is advised (S25).
  "Frame.advise": () => {
    const frame = model.db.probe.listed.filter((r) => r.s.eq("c"));
    frame.advise();
    return frame;
  },
  "Frame.toIR": () => {
    const frame = probe.limit(2);
    frame.toIR();
    return frame;
  },
  "Frame.toString": () => {
    const frame = probe.limit(2);
    frame.toString();
    return frame;
  },
  "Frame.last": () => probe.last("7d", { on: "ts" }),
  // The grid is the smaller of the ttl and the step of the resample (spec §11.3): 1 minute.
  "Frame.cached": () => probe.cached("1m").resample("5m", { on: "ts" }).agg(() => ({ rows: count() })),
  "Frame.after": () => probe.sortBy("ts", "n").after({ ts: param.optional("after_ts", t.DateTime64(3, "UTC")), n: param.optional("after_n", t.UInt32) }),

  // ---- expressions ------------------------------------------------------------
  "CoreOps.eq": criterion((r) => r.n.eq(1)),
  "CoreOps.eqNullSafe": criterion((r) => r.q.eqNullSafe(r.x)),
  "CoreOps.ne": criterion((r) => r.s.ne("x")),
  "CoreOps.isIn": criterion((r) => r.e.isIn(["up"])),
  "CoreOps.notIn": criterion((r) => r.e.notIn(["down"])),
  "CoreOps.isNull": criterion((r) => r.q.isNull()),
  "CoreOps.notNull": criterion((r) => r.q.notNull()),
  "CoreOps.fillNull": column((r) => r.q.fillNull(0)),
  "CoreOps.nullIf": column((r) => r.n.nullIf(0)),
  "CoreOps.mapValues": column((r) => r.s.mapValues({ a: "alpha", b: "beta" }, "other")),
  "CoreOps.coalesce": column((r) => r.q.coalesce(r.x, 0)),
  "CoreOps.cast": column((r) => r.n.cast(t.Nullable(t.Float64))),
  "CoreOps.tryCast": column((r) => r.s.tryCast(t.Float64)),
  "CoreOps.as": column((r) => r.s.as(t.UUID)),
  "OrderOps.lt": criterion((r) => r.n.lt(1)),
  "OrderOps.le": criterion((r) => r.n.le(1)),
  "OrderOps.gt": criterion((r) => r.n.gt(1)),
  "OrderOps.ge": criterion((r) => r.n.ge(1)),
  "OrderOps.between": criterion((r) => r.n.between(1, 9)),
  "OrderOps.clamp": column((r) => r.x.clamp(0, 100)),
  "OrderOps.greatest": column((r) => r.x.greatest(0, r.n)),
  "OrderOps.least": column((r) => r.x.least(100, r.n)),
  "SortOps.asc": () => probe.sortBy((r) => r.n.asc()),
  "SortOps.desc": () => probe.sortBy((r) => r.n.desc({ nulls: "first" })),
  "NumericOps.add": column((r) => r.n.add(1)),
  "NumericOps.sub": column((r) => r.n.sub(1)),
  "NumericOps.rsub": column((r) => r.n.rsub(100)),
  "NumericOps.mul": column((r) => r.n.mul(r.n)),
  "NumericOps.div": column((r) => r.n.div(2)),
  "NumericOps.rdiv": column((r) => r.n.rdiv(1)),
  "NumericOps.divOrNull": column((r) => r.x.divOrNull(r.n)),
  "NumericOps.divOrZero": column((r) => r.x.divOrZero(r.n)),
  "NumericOps.floordiv": column((r) => r.n.floordiv(2)),
  "NumericOps.mod": criterion((r) => r.n.mod(3).eq(0)),
  "NumericOps.pow": column((r) => r.n.pow(2)),
  "NumericOps.neg": column((r) => r.n.neg()),
  "NumericOps.abs": column((r) => r.x.abs()),
  "NumericOps.widen": column((r) => r.n.widen()),
  "NumericOps.round": column((r) => r.x.round(2)),
  "NumericOps.floor": column((r) => r.x.floor()),
  "NumericOps.ceil": column((r) => r.x.ceil()),
  "NumericOps.sign": column((r) => r.x.sign()),
  "NumericOps.ln": column((r) => r.x.ln()),
  "NumericOps.log2": column((r) => r.x.log2()),
  "NumericOps.log10": column((r) => r.x.log10()),
  "NumericOps.exp": column((r) => r.x.exp()),
  "NumericOps.sqrt": column((r) => r.x.sqrt()),
  "NumericOps.erf": column((r) => r.x.erf()),
  "NumericOps.erfc": column((r) => r.x.erfc()),
  "FloatOps.isNaN": criterion((r) => r.x.isNaN()),
  "FloatOps.nanToNull": column((r) => r.x.nanToNull()),
  "FloatOps.isFinite": criterion((r) => r.x.isFinite()),
  "FloatOps.isInfinite": criterion((r) => r.x.isInfinite()),
  "FloatOps.finiteOrNull": column((r) => r.x.finiteOrNull()),
  "BoolOps.and": criterion((r) => r.b.and(r.n.gt(1))),
  "BoolOps.or": criterion((r) => r.b.or(r.n.gt(1))),
  "BoolOps.not": criterion((r) => r.b.not()),
  "TimeAccessors.inRange": criterion((r) => r.ts.inRange("2026-01-01T00:00:00Z", ago("1h"))),
  "MapAccessors.at": column((r) => r.m.at("key")),
  "MapAccessors.keys": column((r) => r.m.keys()),
  "MapAccessors.map.at": column((r) => r.m.map.at(r.s)),
  "MapAccessors.map.keys": column((r) => r.m.map.keys()),
  "MapAccessors.map.values": column((r) => r.m.map.values()),
  "MapAccessors.map.contains": criterion((r) => r.m.map.contains("key")),
  "MapAccessors.map.len": column((r) => r.m.map.len()),
  "StringAccessors.str.len": column((r) => r.s.str.len()),
  "StringAccessors.str.lower": column((r) => r.s.str.lower()),
  "StringAccessors.str.upper": column((r) => r.s.str.upper()),
  "StringAccessors.str.slice": column((r) => r.s.str.slice(2, 3)),
  "StringAccessors.str.contains": criterion((r) => r.s.str.contains("ab")),
  "StringAccessors.str.icontains": criterion((r) => r.s.str.icontains("AB")),
  "StringAccessors.str.startsWith": criterion((r) => r.s.str.startsWith("a")),
  "StringAccessors.str.endsWith": criterion((r) => r.s.str.endsWith("z")),
  "StringAccessors.str.like": criterion((r) => r.s.str.like("a_%")),
  "StringAccessors.str.ilike": criterion((r) => r.s.str.ilike("A_%")),
  "StringAccessors.str.concat": () => probe.select((r) => ({ a: lit("#", t.String).str.concat(r.s), b: r.s.str.concat("-", "ok") })),
  "StringAccessors.str.replace": column((r) => r.s.str.replace("a", "b")),
  "StringAccessors.str.replaceOne": column((r) => r.s.str.replaceOne("a", "b")),
  "StringAccessors.str.trim": column((r) => r.s.str.trim()),
  "StringAccessors.str.trimLeft": column((r) => r.s.str.trimLeft()),
  "StringAccessors.str.trimRight": column((r) => r.s.str.trimRight()),
  "StringAccessors.str.split": column((r) => r.s.str.split(",")),
  "StringAccessors.unbrand": column((r) => r.s.unbrand()),
  "StringAccessors.matches": criterion((r) => r.s.matches("^a")),
  "StringAccessors.str.match": criterion((r) => r.s.str.match("^a")),
  "StringAccessors.str.extract": column((r) => r.s.str.extract("(a+)")),
  "StringAccessors.str.extractAll": column((r) => r.s.str.extractAll("(a+)")),
  "StringAccessors.str.replaceRegex": column((r) => r.s.str.replaceRegex("[^a-z]", "")),
  "StringAccessors.str.padLeft": column((r) => r.s.str.padLeft(5, "0")),
  "StringAccessors.str.padRight": column((r) => r.s.str.padRight(5, " ")),
  "StringAccessors.str.position": column((r) => r.s.str.position("a")),
  "StringAccessors.bytes.len": column((r) => r.s.bytes.len()),
  "StringAccessors.bytes.slice": column((r) => r.s.bytes.slice(1)),
  "StringAccessors.dt.parse": column((r) => r.s.dt.parse({ tz: "UTC" })),
  "TimeAccessors.plus": column((r) => r.ts.plus("5ms")),
  "TimeAccessors.minus": column((r) => r.ts.minus("1mo")),
  "TimeAccessors.lastDayOfMonth": column((r) => r.ts.lastDayOfMonth({ tz: "UTC" })),
  "TimeAccessors.endOfMonth": column((r) => r.ts.endOfMonth({ tz: "UTC" })),
  "TimeAccessors.isEndOfMonth": criterion((r) => r.ts.isEndOfMonth({ tz: "UTC" })),
  "TimeAccessors.addMonths": column((r) => r.ts.addMonths(-1, { tz: "UTC" })),
  "TimeAccessors.addDays": column((r) => r.ts.addDays(7, { tz: "UTC" })),
  "TimeAccessors.addYears": column((r) => r.ts.addYears(1, { tz: "UTC" })),
  "TimeAccessors.addWeeks": column((r) => r.ts.addWeeks(2, { tz: "UTC" })),
  "TimeAccessors.startOfWeek": column((r) => r.ts.startOfWeek({ tz: "UTC" })),
  "TimeAccessors.endOfWeek": column((r) => r.ts.endOfWeek({ tz: "UTC" })),
  "TimeAccessors.startOfMonth": column((r) => r.ts.startOfMonth({ tz: "UTC" })),
  "TimeAccessors.startOfQuarter": column((r) => r.ts.startOfQuarter({ tz: "UTC" })),
  "TimeAccessors.startOfYear": column((r) => r.ts.startOfYear({ tz: "UTC" })),
  "TimeAccessors.endOfQuarter": column((r) => r.ts.endOfQuarter({ tz: "UTC" })),
  "TimeAccessors.endOfYear": column((r) => r.ts.endOfYear({ tz: "UTC" })),
  "TimeAccessors.dt.floor": column((r) => r.ts.dt.floor("1d", { tz: "Europe/Paris" })),
  "TimeAccessors.dt.diff": column((r) => now().dt.diff(r.ts, "mo", { tz: "UTC" })),
  "TimeAccessors.dt.year": column((r) => r.ts.dt.year({ tz: "Europe/Paris" })),
  "TimeAccessors.dt.month": column((r) => r.ts.dt.month({ tz: "UTC" })),
  "TimeAccessors.dt.day": column((r) => r.ts.dt.day()),
  "TimeAccessors.dt.dayOfWeek": column((r) => r.ts.dt.dayOfWeek({ tz: "UTC" })),
  "TimeAccessors.dt.week": column((r) => r.ts.dt.week({ tz: "UTC" })),
  "TimeAccessors.dt.quarter": column((r) => r.ts.dt.quarter({ tz: "UTC" })),
  "TimeAccessors.dt.hour": column((r) => r.ts.dt.hour()),
  "TimeAccessors.dt.minute": column((r) => r.ts.dt.minute()),
  "TimeAccessors.dt.second": column((r) => r.ts.dt.second()),
  "TimeAccessors.dt.format": column((r) => r.ts.dt.format("%Y-%m-%d", { tz: "UTC" })),
  "TimeAccessors.dt.toUnixTimestamp": column((r) => r.ts.dt.toUnixTimestamp("ms")),
  "TimeAccessors.dt.endOfMonth": column((r) => r.ts.dt.endOfMonth({ tz: "UTC" })),
  "TimeAccessors.dt.endOfWeek": column((r) => r.ts.dt.endOfWeek({ tz: "UTC" })),
  // A Date's own (decisions/0037, 0069, 0085): no time of day, and dt.floor over calendar dates from 1970-01-01.
  "DateAccessors.plus": column((r) => r.d.plus("3d")),
  "DateAccessors.minus": column((r) => r.d.minus("1mo")),
  "DateAccessors.lastDayOfMonth": column((r) => r.d.lastDayOfMonth()),
  "DateAccessors.endOfMonth": column((r) => r.d.endOfMonth()),
  "DateAccessors.isEndOfMonth": criterion((r) => r.d.isEndOfMonth()),
  "DateAccessors.addMonths": column((r) => r.d.addMonths(-1)),
  "DateAccessors.addDays": column((r) => r.d.addDays(-35)),
  "DateAccessors.addYears": column((r) => r.d.addYears(1)),
  "DateAccessors.addWeeks": column((r) => r.d.addWeeks(2)),
  "DateAccessors.startOfWeek": column((r) => r.d.startOfWeek()),
  "DateAccessors.endOfWeek": column((r) => r.d.endOfWeek()),
  "DateAccessors.startOfMonth": column((r) => r.d.startOfMonth()),
  "DateAccessors.startOfQuarter": column((r) => r.d.startOfQuarter()),
  "DateAccessors.startOfYear": column((r) => r.d.startOfYear()),
  "DateAccessors.endOfQuarter": column((r) => r.d.endOfQuarter()),
  "DateAccessors.endOfYear": column((r) => r.d.endOfYear()),
  "DateAccessors.dt.floor": column((r) => r.d.dt.floor("1w")),
  "DateAccessors.dt.floorDate": column((r) => r.d.dt.floorDate("1mo")),
  "DateAccessors.dt.diff": column((r) => r.d.dt.diff("2026-01-01", "d")),
  "DateAccessors.dt.year": column((r) => r.d.dt.year()),
  "DateAccessors.dt.month": column((r) => r.d.dt.month()),
  "DateAccessors.dt.day": column((r) => r.d.dt.day()),
  "DateAccessors.dt.dayOfWeek": column((r) => r.d.dt.dayOfWeek()),
  "DateAccessors.dt.week": column((r) => r.d.dt.week()),
  "DateAccessors.dt.quarter": column((r) => r.d.dt.quarter()),
  "DateAccessors.dt.format": column((r) => r.d.dt.format("%Y-%m-%d")),
  "DateAccessors.dt.toUnixTimestamp": column((r) => r.d.dt.toUnixTimestamp("ms")),
  "DateAccessors.dt.endOfMonth": column((r) => r.d.dt.endOfMonth()),
  "DateAccessors.dt.endOfWeek": column((r) => r.d.dt.endOfWeek()),
  "ArrayAccessors.arr.len": column((r) => r.a.arr.len()),
  "ArrayAccessors.arr.at": column((r) => r.a.arr.at(-1)),
  "ArrayAccessors.arr.contains": criterion((r) => r.a.arr.contains(3)),
  "ArrayAccessors.arr.map": column((r) => r.a.arr.map((item) => item.mul(2))),
  "ArrayAccessors.arr.filter": column((r) => r.a.arr.filter((item) => item.gt(1))),
  "ArrayAccessors.arr.exists": criterion((r) => r.a.arr.exists((item) => item.gt(1))),
  "ArrayAccessors.arr.all": criterion((r) => r.a.arr.all((item) => item.ge(0))),
  "ArrayAccessors.arr.distinct": column((r) => r.a.arr.distinct()),
  "ArrayAccessors.arr.sort": column((r) => r.a.arr.sort()),
  "ArrayAccessors.arr.flatten": column((r) => r.aa.arr.flatten()),
  "ArrayAccessors.arr.sum": column((r) => r.a.arr.sum()),
  "ArrayAccessors.arr.join": column((r) => r.as.arr.join(",")),
  "ArrayAccessors.arr.reverse": column((r) => r.a.arr.reverse()),
  "ArrayAccessors.arr.slice": column((r) => r.a.arr.slice(1, 2)),
  "ArrayAccessors.arr.indexOf": column((r) => r.a.arr.indexOf(1)),
  "ArrayAccessors.arr.min": column((r) => r.a.arr.min()),
  "ArrayAccessors.arr.max": column((r) => r.a.arr.max()),
  "JsonAccessors.jsonPath": column((r) => r.j.jsonPath("user.age", t.Int64)),
  "JsonAccessors.jsonHas": criterion((r) => r.j.jsonHas("user.age")),
  "JsonAccessors.jsonKeys": column((r) => r.j.jsonKeys()),
  "TupleAccessors.tupleAt": column((r) => r.tup.tupleAt(2)),
  "TupleAccessors.tupleField": column((r) => r.tup.tupleField("label")),
  "DynamicAccessors.is": () => tableRef("probe", "dynamic").filter(tableRef("probe", "dynamic").col("s").is["BUY"]!),
  "DynamicAccessors.inRange": () => tableRef("probe", "dynamic").filter(tableRef("probe", "dynamic").col("ts").inRange("2026-01-01T00:00:00Z", ago("1h"))),
  "DynamicAccessors.at": () => tableRef("probe", "dynamic").select(() => ({ v: tableRef("probe", "dynamic").col("m").at("k") })),
  "DynamicAccessors.map": () => tableRef("probe", "dynamic").select(() => ({ v: tableRef("probe", "dynamic").col("m").map.values() })),
  "DynamicAccessors.arr": () => tableRef("probe", "dynamic").select(() => ({ v: tableRef("probe", "dynamic").col("a").arr.len() })),
  "DynamicAccessors.tupleAt": () => tableRef("probe", "dynamic").select(() => ({ v: tableRef("probe", "dynamic").col("tup").tupleAt(1) })),
  "DynamicAccessors.tupleField": () => tableRef("probe", "dynamic").select(() => ({ v: tableRef("probe", "dynamic").col("tup").tupleField("label") })),
  "DynamicAccessors.lastDayOfMonth": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").lastDayOfMonth({ tz: "UTC" }) })),
  "DynamicAccessors.endOfMonth": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").endOfMonth({ tz: "UTC" }) })),
  "DynamicAccessors.isEndOfMonth": () => probe.untyped().filter(probe.untyped().col("ts").isEndOfMonth({ tz: "UTC" })),
  "DynamicAccessors.addMonths": () => probe.untyped().select(() => ({ v: probe.untyped().col("d").addMonths(-1) })),
  "DynamicAccessors.addDays": () => probe.untyped().select(() => ({ v: probe.untyped().col("d").addDays(7) })),
  "DynamicAccessors.addYears": () => probe.untyped().select(() => ({ v: probe.untyped().col("d").addYears(1) })),
  "DynamicAccessors.addWeeks": () => probe.untyped().select(() => ({ v: probe.untyped().col("d").addWeeks(2) })),
  "DynamicAccessors.startOfWeek": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").startOfWeek({ tz: "UTC" }) })),
  "DynamicAccessors.endOfWeek": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").endOfWeek({ tz: "UTC" }) })),
  "DynamicAccessors.startOfMonth": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").startOfMonth({ tz: "UTC" }) })),
  "DynamicAccessors.startOfQuarter": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").startOfQuarter({ tz: "UTC" }) })),
  "DynamicAccessors.startOfYear": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").startOfYear({ tz: "UTC" }) })),
  "DynamicAccessors.endOfQuarter": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").endOfQuarter({ tz: "UTC" }) })),
  "DynamicAccessors.endOfYear": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").endOfYear({ tz: "UTC" }) })),
  "DynamicAccessors.dt": () => probe.untyped().select(() => ({ v: probe.untyped().col("ts").dt.floor("1d", { tz: "UTC" }) })),

  // ---- reductions -------------------------------------------------------------
  "CommonKernels.count": measure((r) => r.q.count()),
  "CommonKernels.nunique": measure((r) => r.s.nunique({ approx: true })),
  "CommonKernels.first": inOrderMeasure((r) => r.s.first({ orderBy: "ts" })),
  "CommonKernels.last": inOrderMeasure((r) => r.s.last()),
  "CommonKernels.argMax": measure((r) => r.x.argMax(r.ts)),
  "CommonKernels.argMin": measure((r) => r.s.argMin([r.b, r.ts])),
  "CommonKernels.groupArray": measure((r) => r.s.groupArray()),
  "CommonKernels.groupUniqArray": measure((r) => r.s.groupUniqArray()),
  "CommonKernels.topK": measure((r) => r.s.topK(3)),
  "CommonKernels.any": measure((r) => r.s.any()),
  "CommonKernels.anyLast": measure((r) => r.s.anyLast()),
  "StringKernels.stringAgg": measure((r) => r.s.stringAgg(",")),
  "CommonKernels.shift": inOrder((r) => r.n.shift(1, { by: "s", orderBy: ["ts", { by: r.n, dir: "desc" }] })),
  "CommonKernels.lag": inOrder((r) => r.n.lag(1, { by: "s", orderBy: ["ts", "n"], default: 0 })),
  "CommonKernels.lead": inOrder((r) => r.n.lead(1, { by: "s", orderBy: ["ts", "n"] })),
  "OrderKernels.min": measure((r) => r.ts.min()),
  "OrderKernels.max": measure((r) => r.s.max()),
  "NumericKernels.sum": measure((r) => r.n.sum({ minCount: 2 })),
  "NumericKernels.sumOrNull": measure((r) => r.n.sumOrNull()),
  "NumericKernels.mean": measure((r) => r.n.mean()),
  "NumericKernels.median": measure((r) => r.x.median({ approx: true })),
  "NumericKernels.quantile": measure((r) => r.x.quantile(0.95)),
  "NumericKernels.quantiles": measure((r) => r.x.quantiles([0.5, 0.95])),
  "NumericKernels.std": measure((r) => r.x.std()),
  "NumericKernels.var": measure((r) => r.x.var({ ddof: 0 })),
  "NumericKernels.cov": measure((r) => r.x.cov(r.n)),
  "NumericKernels.corr": measure((r) => r.x.corr(r.n)),
  "NumericKernels.wavg": measure((r) => r.x.wavg(r.n)),
  "NumericKernels.ewm": inOrderMeasure((r) => r.x.ewm({ halflife: "1h", orderBy: "ts" })),
  "NumericKernels.diff": inOrder((r) => r.n.diff(1, { orderBy: "ts" })),
  "NumericKernels.pctChange": inOrder((r) => r.x.pctChange(1, { orderBy: "ts" })),
  "BoolKernels.sum": measure((r) => r.b.sum()),
  "BoolKernels.mean": measure((r) => r.b.mean()),
  "AggOps.where": measure((r) => r.n.sum().where(r.b)),
  "AggOps.distinct": measure((r) => r.s.count().distinct()),
  "AggOps.cum": inOrder((r) => r.n.sum().cum({ by: "s", orderBy: "ts" })),
  "AggOps.roll": inOrder((r) => r.n.sum().roll({ rows: 3, by: "s", orderBy: "ts" })),
  "AggOps.over": column((r) => r.x.mean().over({ by: ["s", r.e], support: "perLeaf" })),
};
