// Pass 2 rewrites and kernel verification (issue #35; spec §10, §3.5; LAWS L3; decisions/0052).
//
//   - Pass 2 pushes single-side post-join filters into join inputs when semantics are preserved.
//   - Source maps retain original verb positions for rewritten predicates.
//   - `sql({ rewrites: false })` disables pass 2 without affecting other behavior.
//   - The kernel re-binds rewritten plans and verifies schema, roles, parameters, and ledger (E-INTERNAL on mismatch).
//
// Semantic equivalence with and without rewrites is tested on generated plans in test/reference.test.ts (L3 [property]).

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, law, param, t, tableRef } from "../src/index.ts";
import { futures } from "../src/packs/futures.ts";
import { qf } from "../src/packs/qf.ts";
import { bind, confirm } from "../src/bind.ts";
import { pushIntoJoin, reads, testing, type Rule } from "../src/rewrite.ts";
import { sourceKey } from "../src/sql.ts";
import { WRONG_REWRITES } from "./differential.ts";
import { engine } from "./fixture.ts";
import { mapFaults } from "./sourcemap.ts";

const l = tableRef("db", "l", { k: t.UInt32, a: t.String, x: t.Float64, d: t.Decimal(9, 2), w: t.Decimal(40, 3) });
const r = tableRef("db", "r", { k: t.UInt32, a: t.String, y: t.UInt8 });
const s = tableRef("db", "s", { k: t.UInt32, z: t.UInt8 });
type Row = any;

function refusal(run: () => unknown): ChdfError | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, String(error));
    return error;
  }
  return undefined;
}
/** Where each predicate's text is: in the left input, the right input, or the join's own WHERE. */
function placed(frame: { sql(options?: { rewrites?: boolean }): { sql: string } }, rewrites = true): string {
  const { sql } = frame.sql({ rewrites });
  const join = sql.indexOf(" ALL ");
  const on = sql.lastIndexOf(" ON ");
  const where = (part: string): string => (part.match(/ WHERE (.*?)(?:\) AS _chdf_\d+$|$)/)?.[1] ?? "");
  return JSON.stringify({ left: where(sql.slice(0, join)), right: where(sql.slice(join, on)), after: where(sql.slice(on)) });
}

test("L3 [fixture]: pass 2 pushes single-side post-join filters into the matching join input only when semantics are preserved", () => {
  const filter = (row: Row) => [row.x.gt(1), row.y.lt(3), row.a_right.eq("p"), row.a.eq(row.a_right)];
  // An inner join: a predicate on the left goes left, one on the right goes right under its own name there, one on both stays.
  const inner = placed(l.join(r, { on: "k" }).filter(filter));
  assert.equal(inner, JSON.stringify({ left: "(_chdf_0.`x` > {_chdf_p0:Float64})", right: "(_chdf_1.`y` < {_chdf_p1:UInt8}) AND (_chdf_1.`a` = {_chdf_p2:String})", after: "(_chdf_2.`_chdf_l1` = _chdf_3.`_chdf_r1`)" }));
  // Without pass 2 every predicate is after the join.
  assert.equal(JSON.parse(placed(l.join(r, { on: "k" }).filter(filter), false)).left, "");
  // A left join: the left side's predicate moves, and none on the right does, since a left row that met nothing has NULL there.
  const left = JSON.parse(placed(l.join(r, { on: "k", how: "left" }).filter(filter)));
  assert.equal(left.left, "(_chdf_0.`x` > {_chdf_p0:Float64})");
  assert.equal(left.right, "");
  assert.match(left.after, /`_chdf_r2`, NULL\) < \{_chdf_p1:UInt8\}/);
  // A semi or an anti join has the left side's columns alone: every predicate moves.
  for (const how of ["semi", "anti"] as const) {
    const moved = JSON.parse(placed(l.join(r, { on: "k", how }).filter((row: Row) => [row.x.gt(1), row.k.ne(2)])));
    assert.equal(moved.left, "(_chdf_0.`x` > {_chdf_p0:Float64}) AND (_chdf_0.`k` != {_chdf_p1:UInt32})", how);
    // What is left after an anti join is its own condition: the rows that met nothing.
    assert.equal(moved.after, how === "semi" ? "" : "(NOT ifNull(_chdf_3.`_chdf_seen` = 1, 0))", how);
  }
  // A parameter is met earlier once its predicate moves: the kernel compares the parameters by name, not by where they are met.
  const twice = l.join(r, { on: "k", where: (_ll: Row, rr: Row) => rr.y.gt(param("late", t.UInt8)) }).filter((row: Row) => row.x.gt(param("early", t.Float64))).bind({ late: 1, early: 2 });
  assert.match(JSON.parse(placed(twice)).left, /\{early:Float64\}/);
  // A key is the left side's column; a predicate on parameters alone moves too, and keeps its parameter.
  const keyed = l.join(r, { on: "k" }).filter((row: Row) => [row.k.eq(param("p", t.UInt32))]).bind({ p: 3 });
  assert.match(JSON.parse(placed(keyed)).left, /_chdf_0\.`k` = \{p:UInt32\}/);
  // A predicate that can make the query fail moves only into the left side of a left join, which keeps every left row (S13).
  const failing = (row: Row) => [row.d.mul(row.d).gt(1)];
  assert.equal(JSON.parse(placed(l.join(r, { on: "k" }).filter(failing))).left, "");
  assert.notEqual(JSON.parse(placed(l.join(r, { on: "k", how: "left" }).filter(failing))).left, "");
  // So can a decimal of more than 38 digits compared with one of other places (spec §17); one of the same places cannot.
  assert.equal(JSON.parse(placed(l.join(r, { on: "k" }).filter((row: Row) => row.w.gt(row.d)))).left, "");
  assert.notEqual(JSON.parse(placed(l.join(r, { on: "k" }).filter((row: Row) => row.w.gt(row.w)))).left, "");
  assert.notEqual(JSON.parse(placed(l.join(r, { on: "k" }).filter((row: Row) => row.d.widen().gt(row.d)))).left, "", "decimals <= 38 digits should still push down");
});

test("L3, S6 [fixture]: after join({ knownAt: 'later' }), left knownAt filters stay above the join while right filters still push down (#246)", () => {
  const kl = tableRef("db", "kl", { k: t.UInt32, at: t.DateTime("UTC"), x: t.Float64 }).withRoles({ knownAt: { column: "at" } });
  const kr = tableRef("db", "kr", { k: t.UInt32, at: t.DateTime("UTC"), y: t.UInt8 }).withRoles({ knownAt: { column: "at" } });
  for (const how of ["inner", "left"] as const) {
    const moved = JSON.parse(placed(kl.join(kr, { on: "k", how, knownAt: "later" }).filter((w: Row) => [w.at.ge("2026-01-01T00:00:00Z"), w.x.gt(1), w.at_right.ge("2026-01-01T00:00:00Z")])));
    assert.equal(moved.left, "(_chdf_0.`x` > {_chdf_p0:Float64})", how);
    assert.equal(moved.right, how === "inner" ? "(_chdf_1.`at` >= {_chdf_p1:DateTime('UTC')})" : "", how);
    assert.match(moved.after, how === "inner" ? /^\(greatest\(_chdf_\d\.`_chdf_l1`, _chdf_\d\.`_chdf_r1`\) >= \{_chdf_p1:DateTime\('UTC'\)\}\)$/ : /^\(if\(.*greatest.*\) >= \{_chdf_p1:DateTime\('UTC'\)\}\) AND /, how);
  }
  // Without the later of the two, the left side's column is its own, and its predicate moves.
  assert.match(JSON.parse(placed(kl.join(kr, { on: "k" }).filter((w: Row) => w.at.ge("2026-01-01T00:00:00Z")))).left, /_chdf_0\.`at` >= /);
});

test("L3 [fixture]: pushed-down predicates keep their original filter source-map positions and plan hash (§10)", () => {
  const frame = l.join(r, { on: "k" }).filter((row: Row) => [row.a.eq(row.a_right), row.x.gt(1), row.y.lt(3)]);
  const on = frame.sql();
  const off = frame.sql({ rewrites: false });
  assert.equal(on.planHash, off.planHash);
  assert.deepEqual(on.ledger, off.ledger);
  const at = (path: readonly (string | number)[]) => on.map.find((entry) => JSON.stringify(entry.path) === JSON.stringify(path))!;
  for (const [i, text] of [[0, "(_chdf_2.`_chdf_l1` = _chdf_3.`_chdf_r1`)"], [1, "(_chdf_0.`x` > {_chdf_p0:Float64})"], [2, "(_chdf_1.`y` < {_chdf_p1:UInt8})"]] as const) {
    const entry = at(["root", "predicates", i]);
    assert.equal(on.sql.slice(...entry.range), text, `predicate ${i}`);
    assert.equal(entry.verb, 2);
  }
  // The join is at position 1 and its left table at 0, as written.
  assert.equal(at(["root", "source"]).verb, 1);
  assert.ok(on.map.some((entry) => JSON.stringify(entry.path) === '["root","source","left"]' && entry.verb === 0 && on.sql.slice(...entry.range) === "`db`.`l`"));
  // Validate sql() option types: `rewrites` must be boolean, `now` requires a timezone (S15, #229), unsupported codecs throw E-CAPABILITY (#202, finding 6).
  const sql = (options: unknown) => refusal(() => (frame as unknown as { sql(o: unknown): unknown }).sql(options));
  assert.equal(sql({ rewrites: "no" })?.code, "E-TYPE");
  assert.equal(sql({ now: "2026-01-01T00:00:00Z" }), undefined);
  assert.match(sql({ now: "2026-01-01 00:00:00" })?.message ?? "", /^E-TYPE: Timestamp "2026-01-01 00:00:00" is missing a time zone designator/);
  assert.equal(sql({ codec: "arrow_uncompressed" }), undefined);
  assert.equal(sql({ codec: "row_binary" }), undefined);
  assert.equal(sql({ codec: 42 })?.code, "E-TYPE");
  assert.equal(sql({ codec: "json_compact" })?.code, "E-CAPABILITY");
});

/** Every entry of the source map with pass 2 has the position, as written, of the entry at its path without it. */
function sameVerbs(frame: { sql(options?: { rewrites?: boolean }): { map: readonly { path: readonly (string | number)[]; verb: number }[] } }, what: string): void {
  const written = new Map(frame.sql({ rewrites: false }).map.map((entry) => [JSON.stringify(entry.path), entry.verb]));
  const moved = frame.sql().map;
  assert.ok(moved.length > 0, what);
  for (const entry of moved) assert.equal(entry.verb, written.get(JSON.stringify(entry.path)), `${what}: ${JSON.stringify(entry.path)}`);
}

test("L3 [fixture]: plans lengthened or shortened by pass 2 preserve original verb positions in source maps (#202, finding 2)", () => {
  const rs = r.join(s, { on: "k", suffix: "_s" });
  // A right side whose filter moves into its own join's left input: the sort on top is still at 3, and the right side at its top.
  sameVerbs(l.join(rs.filter((w: Row) => [w.y.gt(1), w.z.gt(w.y)]).sortBy("k"), { on: "k" }), "a right side made longer");
  // The same right side wholly moved: shorter by one.
  sameVerbs(l.join(rs.filter((w: Row) => [w.y.gt(1)]).sortBy("k"), { on: "k" }), "a right side made shorter");
  // Two filters in a row over a join, the lower one moved whole, and the upper one moved into both sides.
  sameVerbs(l.join(r, { on: "k" }).filter((w: Row) => w.x.gt(1)).filter((w: Row) => [w.y.lt(3), w.x.lt(9)]).sortBy("k"), "two filters over one join");
  // A join on the left side of a join, each read by a filter, and a left join on the right side read by one.
  sameVerbs(l.join(r, { on: "k" }).filter((w: Row) => w.y.gt(0)).join(s, { on: "k" }).filter((w: Row) => [w.z.gt(1), w.x.gt(0)]), "joins down a chain");
  sameVerbs(l.join(r.join(s, { on: "k", how: "left" }).filter((w: Row) => w.y.gt(1)), { on: "k", how: "left" }).filter((w: Row) => w.x.gt(0)), "left joins");
});

test("L3, S26 [fixture]: optional parameters inside post-join arithmetic filters push down cleanly whether bound, omitted, or unbound (#202, finding 1)", () => {
  const optional = { lhs: param.optional("p", t.UInt32), rhs: param.optional("q", t.UInt8) };
  for (const how of ["inner", "left", "semi", "anti"] as const) {
    const left = l.join(r, { on: "k", how }).filter((w: Row) => w.k.add(optional.lhs).gt(1));
    for (const [what, frame] of [["unbound", left], ["bound", left.bind({ p: 2 })], ["omitted", left.bind({ p: undefined })]] as const) {
      assert.equal(refusal(() => frame.sql()), undefined, `${how}, ${what}`);
      assert.equal(JSON.parse(placed(frame)).left === "", what === "omitted", `${how}, ${what}: predicate should push down or be omitted`);
    }
  }
  // On the right side of an inner join, read there under its own name.
  const right = l.join(r, { on: "k" }).filter((w: Row) => w.y.add(optional.rhs).gt(1)).bind({ q: 1 });
  assert.match(JSON.parse(placed(right)).right, /_chdf_1\.`y` \+ \{q:UInt8\}/);
  // What the kernel refuses says its code once.
  testing.rules = [WRONG_REWRITES["into the wrong side"]!];
  try {
    assert.doesNotMatch(refusal(() => l.join(r, { on: "k", how: "left" }).filter((w: Row) => [w.y.lt(3)]).sql())!.message, /E-NAME: E-NAME/);
  } finally {
    testing.rules = undefined;
  }
});

test("L3 [fixture]: predicates moved by chained rewrite rules preserve their original filter positions (#202, finding 4)", () => {
  // A rule that is right on its own: what reads the left side alone, into it.
  const leftOnly: Rule = (filter, join, context) => {
    const left = new Set(context.names(join.left));
    const moved = filter.predicates.flatMap((predicate, i) => ((read) => (read && [...read].every((name) => left.has(name)) && (join.how === "left" || !context.failable(predicate)) ? [i] : []))(reads(predicate)));
    return moved.length ? { left: moved, right: [] } : undefined;
  };
  testing.rules = [leftOnly, pushIntoJoin];
  try {
    const frame = l.join(r, { on: "k" }).filter((w: Row) => [w.x.gt(1), w.a.eq(w.a_right), w.y.lt(2)]);
    const { sql, map } = frame.sql();
    const text = (i: number) => map.filter((entry) => JSON.stringify(entry.path) === JSON.stringify(["root", "predicates", i])).map((entry) => sql.slice(...entry.range));
    assert.deepEqual([text(0), text(1), text(2)], [["(_chdf_0.`x` > {_chdf_p0:Float64})"], ["(_chdf_2.`_chdf_l1` = _chdf_3.`_chdf_r1`)"], ["(_chdf_1.`y` < {_chdf_p1:UInt8})"]]);
    sameVerbs(frame, "two rules");
  } finally {
    testing.rules = undefined;
  }
});

test("L3 [fixture]: compiled query parameters keep the original plan order with pass 2 enabled (#202, finding 5)", () => {
  const frame = l.join(r, { on: "k", where: (_ll: Row, rr: Row) => rr.y.gt(param("late", t.UInt8)) }).filter((w: Row) => [w.x.add(w.y.widen()).gt(param("q", t.Float64)), w.x.gt(param("early", t.Float64))]);
  for (const bound of [frame, frame.bind({ late: 1, q: 2, early: 3 })]) {
    const [on, off] = [bound.sql(), bound.sql({ rewrites: false })];
    assert.match(JSON.parse(placed(bound)).left, /\{early:Float64\}/);
    assert.deepEqual(on.params.map((p) => p.name), off.params.map((p) => p.name));
    assert.deepEqual(on.unbound.map((p) => p.name), off.unbound.map((p) => p.name));
  }
  assert.deepEqual(frame.sql().unbound.map((p) => p.name), ["late", "q", "early"]);
});

let sharedDb: ReturnType<typeof engine> | undefined;
const getDb = () => (sharedDb ??= engine());

test("L3, S13 [fixture]: failable predicates stay above inner joins so filtered-out rows do not trigger decimal overflow", () => {
  const db = getDb();
  db.exec("CREATE TABLE market.dl (k UInt32, d Decimal(38, 2)) ENGINE = Memory");
  db.exec("CREATE TABLE market.dr (k UInt32) ENGINE = Memory");
  db.load("market.dl", [{ k: 1, d: "1.50" }, { k: 2, d: "99999999999999999999.99" }]);
  db.load("market.dr", [{ k: 1 }]);
  const dl = tableRef("market", "dl", { k: t.UInt32, d: t.Decimal(38, 2) });
  const dr = tableRef("market", "dr", { k: t.UInt32 });
  // The square of the second row's d is too big for its type: it fails there, and only there, and the join removes that row.
  const frame = dl.join(dr, { on: "k", expect: "m:1" }).filter((w: Row) => w.d.mul(w.d).gt(1));
  // The old analyzer moves a predicate through a join itself, before the query plan: both are turned off.
  const kept = { query_plan_filter_push_down: 0, enable_optimize_predicate_expression: 0 };
  const run = (settings: Record<string, number>): string => {
    try {
      return JSON.stringify(db.run(frame, settings));
    } catch (error) {
      // The whole message: a server engine names itself in front of the server's words.
      return (error as Error).message;
    }
  };
  assert.equal(JSON.parse(placed(frame)).left, "");
  assert.equal(run(kept), '[{"k":"1","d":"1.5"}]');
  // By default the server moves the filter itself and the query fails as written: spec §17 says so.
  assert.match(run({}), /Decimal convert overflow/);
  testing.rules = [WRONG_REWRITES["a predicate that can fail, into the left side of an inner join"]!];
  try {
    assert.notEqual(JSON.parse(placed(frame)).left, "");
    assert.match(run(kept), /Decimal convert overflow/);
  } finally {
    testing.rules = undefined;
  }
});

test("L13 [fixture]: pass 2 scales linearly with join/filter count and predicate depth (#202, finding 3)", () => {
  // The work is counted as the lookups of maps, which every pass makes for each node it meets: a count, so no clock can make it flaky.
  const work = (run: () => unknown): number => {
    const [weak, plain] = [WeakMap.prototype.get, Map.prototype.get];
    let n = 0;
    WeakMap.prototype.get = function (this: WeakMap<object, unknown>, key: object) {
      n++;
      return weak.call(this, key);
    };
    Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
      n++;
      return plain.call(this, key);
    };
    try {
      run();
    } finally {
      [WeakMap.prototype.get, Map.prototype.get] = [weak, plain];
    }
    return n;
  };
  const pairs = (n: number): { sql(options?: { rewrites?: boolean }): unknown } => {
    let frame: Row = l;
    for (let j = 0; j < n; j++) frame = frame.join(r, { on: "k", how: "semi" }).filter((w: Row) => w.x.gt(j));
    return frame;
  };
  const deep = (n: number) =>
    l.join(r, { on: "k" }).filter((w: Row) => {
      let sum = w.k;
      for (let j = 0; j < n; j++) sum = sum.add(1);
      return sum.gt(0);
    });
  for (const [what, make] of [["joins and filters", pairs], ["a deep predicate", deep]] as const) {
    const [small, large] = [make(100), make(200)];
    const [on, off, doubled] = [work(() => small.sql()), work(() => small.sql({ rewrites: false })), work(() => large.sql())];
    assert.ok(doubled < 2.2 * on, `${what}: ${on} became ${doubled}`);
    assert.ok(on < 2.5 * off, `${what}: ${on} with pass 2, ${off} without`);
  }
});

test("L3 [fixture]: invalid rewrites that break schema or binding fail with E-INTERNAL while row-only bugs are caught by differential tests", () => {
  const frame = l.join(r, { on: "k", how: "left" }).filter((row: Row) => [row.y.lt(3)]);
  const under = (name: string): ChdfError | undefined => {
    testing.rules = [WRONG_REWRITES[name]!];
    try {
      return refusal(() => frame.sql());
    } finally {
      testing.rules = undefined;
    }
  };
  // A left join made inner: the right side's columns are no longer nullable, whatever the rows.
  assert.match(under("into the right side of a left join, which becomes inner")!.message, /^E-INTERNAL: Rewrite pass altered plan schema: .*"y","UInt8",true.* became .*"y","UInt8",false/);
  assert.equal(under("into the right side of a left join, which becomes inner")!.suggestion, "Report this bug with the plan from toIR(): this is a defect in chdf, not in your query.");
  // A predicate moved to a side that does not have its column: the plan pass 2 gave does not bind.
  assert.match(under("into the wrong side")!.message, /^E-INTERNAL: Rewrite pass produced an invalid plan rejected by the binder: E-NAME: /);
  // A predicate on the right side moved into the right side of a left join keeps the schema, the roles, the parameters and the
  // ledger: the kernel lets it through, and it writes other rows (test/reference.test.ts finds it).
  assert.equal(under("into the right side of a left join"), undefined);
});

test("L3 [fixture]: pass 2 verification compares schema, roles, parameters, and ledger while ignoring verb positions", () => {
  const sources = new Map([[sourceKey("db", "l"), (l as unknown as { cols: readonly unknown[] }).cols as never]]);
  const bound = (frame: { toIR(): { root: unknown } }, bindings = new Map<string, unknown>()) => bind(frame.toIR().root as never, sources, bindings);
  const plain = l.filter((row: Row) => row.x.gt(1));
  const same = (a: ReturnType<typeof bound>, b: ReturnType<typeof bound>): string | undefined => refusal(() => confirm(a, b))?.message;
  assert.equal(same(bound(plain), bound(l.filter((row: Row) => row.x.gt(2)))), undefined);
  assert.match(same(bound(plain), bound(plain.select("k", "x")))!, /^E-INTERNAL: Rewrite pass altered plan schema/);
  assert.match(same(bound(plain), bound(l.withRoles({ entityKeys: ["k"] }).filter((row: Row) => row.x.gt(1))))!, /^E-INTERNAL: Rewrite pass altered plan roles/);
  assert.match(same(bound(plain), bound(plain.expect(law.unique("k"), { assume: true })))!, /^E-INTERNAL: Rewrite pass altered plan ledger/);
  const withParam = l.filter((row: Row) => row.x.gt(param("p", t.Float64)));
  assert.match(same(bound(withParam, new Map([["p", 1]])), bound(withParam, new Map([["p", 2]])))!, /^E-INTERNAL: Rewrite pass altered plan parameters/);
  // A position on the chain is not compared: the same drop of a role, reported at another verb, is the same.
  const measured = l.withRoles({ measures: [["x", { kind: "additive" }]] });
  assert.equal(same(bound(measured.filter((row: Row) => row.k.gt(1)).distinct()), bound(measured.distinct().filter((row: Row) => row.k.gt(1)))), undefined);
});

test("L3 [fixture]: pass 2 projection pushdown prunes unused columns on wide tables across multi-stage subqueries and joins while preserving rightSuffix, failable expressions, keyless measures, and source maps (#268)", () => {
  const cols: Record<string, typeof t.UInt32> = { k: t.UInt32 };
  for (let i = 0; i < 200; i++) cols[`c${i}`] = t.UInt32;
  const wideL = tableRef("db", "wide_l", cols);
  const wideR = tableRef("db", "wide_r", cols);

  const wideChain = wideL
    .filter((w: Row) => w.c1.gt(5))
    .sortBy("c2")
    .limit(50)
    .assign((w: Row) => ({ dead: w.c3.add(1), live: w.c0.add(w.c4) }))
    .join(wideR.filter((w: Row) => w.c10.lt(9)), { on: "k", suffix: "_r" })
    .select("k", "live", "c199_r");

  const on = wideChain.sql();
  const off = wideChain.sql({ rewrites: false });
  assert.equal(on.planHash, off.planHash);
  assert.deepEqual(on.ledger, off.ledger);
  assert.ok(on.sql.length < off.sql.length / 10, `expected >10x shrink on 200-col join: ${on.sql.length} vs ${off.sql.length}`);
  assert.doesNotMatch(on.sql, /`c50`|`c3`|`dead`/);
  assert.match(off.sql, /`c50`/);
  assert.match(on.sql, /`c199_r`/);
  sameVerbs(wideChain, "200-column wide join chain");

  // Colliding right-side name keeps its suffix even when the left side's colliding column is pruned.
  const suffixed = l.join(r, { on: "k" }).select("k", "a_right");
  const sufSql = suffixed.sql().sql;
  assert.match(sufSql, /AS `a_right`/);
  assert.doesNotMatch(sufSql, /_chdf_0\.`a`/);
  sameVerbs(suffixed, "rightSuffix collision with pruned left column");

  // Failable dead assign expression (decimal overflow) in an inner stage is NOT pruned so error semantics match L3.
  const failAssign = l.assign((w: Row) => ({ boom: w.d.mul(w.d) })).limit(5).filter((w: Row) => w.k.gt(0)).select("k");
  assert.match(failAssign.sql().sql, /\*/);
  const safeAssign = l.assign((w: Row) => ({ safe: w.k.add(1) })).limit(5).filter((w: Row) => w.k.gt(0)).select("k");
  assert.doesNotMatch(safeAssign.sql().sql, /\+/);
  assert.match(safeAssign.sql({ rewrites: false }).sql, /\+/);

  // Keyless agg retains a reduction column when outer stage drops all measures (decision 0039 point 6).
  const keyless = l.agg((w: Row) => ({ a: w.x.sum(), b: w.x.mean() })).select((w: Row) => ({ one: w.a.isNull().not() }));
  assert.match(keyless.sql().sql, /sum\(/);
  assert.doesNotMatch(keyless.sql().sql, /avgOrNull/);
  sameVerbs(keyless, "keyless agg dead measure pruned");

  // Self-joins and shared sub-frames with different per-branch column needs must never collide in liveMap (L11).
  const selfJoin = l.filter((w: Row) => w.x.gt(1)).join(l.select("k", "a"), { on: "k" });
  assert.match(selfJoin.sql().sql, /_chdf_0\.`x`/);
  assert.doesNotMatch(selfJoin.sql().sql, /_chdf_1\.`x`/);
  sameVerbs(selfJoin, "self-join with shared table scan");
  const shared = l.filter((w: Row) => w.x.gt(0));
  const sharedJoin = shared.join(shared.select("k"), { on: "k" }).select("k", "a");
  assert.match(sharedJoin.sql().sql, /_chdf_0\.`a`/);
  assert.doesNotMatch(sharedJoin.sql().sql, /_chdf_1\.`a`/);
  sameVerbs(sharedJoin, "shared sub-frame self-join");
});

test("L3 [fixture]: pass 2 lowers filter-only inner joins to semi-joins when uniqueness is proved, validated, or downstream-deduped, and leaves non-unique or value-reading joins inner (#268)", () => {
  const uniqueR = r.groupBy("k").agg((w: Row) => ({ maxY: w.y.max() }));
  // chdf lowers `how: "semi"` as `ALL INNER JOIN (SELECT DISTINCT <keys> FROM <right>)` so ClickHouse runs every join algorithm.
  const SEMI_SQL = /ALL INNER JOIN \(SELECT DISTINCT /;

  // Proved unique right side + filter pushed into right side + only left columns projected -> semi-join lowering.
  const semiProved = l.join(uniqueR, { on: "k" }).filter((w: Row) => w.maxY.gt(2)).select("k", "x");
  assert.match(semiProved.sql().sql, SEMI_SQL);
  assert.doesNotMatch(semiProved.sql({ rewrites: false }).sql, SEMI_SQL);
  assert.equal(semiProved.sql().sql, l.semiJoin(uniqueR.filter((w: Row) => w.maxY.gt(2)), { on: "k" }).select("k", "x").sql().sql);
  assert.equal(semiProved.sql().planHash, semiProved.sql({ rewrites: false }).planHash);
  sameVerbs(semiProved, "proved unique filter-only inner -> semi");

  // Validated m:1 filter-only inner join lowers to semi while keeping runtime validation checks.
  const semiValidated = l.join(r, { on: "k", expect: "m:1", validate: true }).select("k", "x");
  assert.match(semiValidated.sql().sql, SEMI_SQL);
  assert.doesNotMatch(semiValidated.sql({ rewrites: false }).sql, SEMI_SQL);
  assert.equal(semiValidated.sql().checks.length, semiValidated.sql({ rewrites: false }).checks.length);
  assert.equal(semiValidated.sql().checks.length, 1);
  sameVerbs(semiValidated, "validated m:1 filter-only inner -> semi");

  // Unproved m:m join followed by distinct() lowers to semi because distinct eliminates multiplicity.
  const semiDeduped = l.join(r, { on: "k" }).select("k", "x").distinct();
  assert.match(semiDeduped.sql().sql, SEMI_SQL);
  assert.doesNotMatch(semiDeduped.sql({ rewrites: false }).sql, SEMI_SQL);
  sameVerbs(semiDeduped, "m:m filter-only inner + distinct -> semi");

  // Negative cases that must remain inner joins (no semi SELECT DISTINCT):
  // 1. Unproved m:m / unvalidated m:1 without distinct (duplicate right keys change row multiplicity).
  assert.doesNotMatch(l.join(r, { on: "k" }).select("k", "x").sql().sql, SEMI_SQL);
  assert.doesNotMatch(l.join(r, { on: "k", expect: "m:1" }).select("k", "x").sql().sql, SEMI_SQL);
  // 2. Right-side non-key column projected in output.
  assert.doesNotMatch(l.join(uniqueR, { on: "k" }).select("k", "maxY").sql().sql, SEMI_SQL);
  // 3. Cross-side join `where` predicate (semi join cannot reference both sides in ON/WHERE the same way).
  assert.doesNotMatch(l.join(uniqueR, { on: "k", where: (ll: Row, rr: Row) => ll.x.gt(rr.maxY.widen()) }).select("k", "x").sql().sql, SEMI_SQL);
  // 4. knownAt: "later" combines both sides' timestamps.
  const kl = tableRef("db", "kl", { k: t.UInt32, at: t.Nullable(t.DateTime("UTC")) }).withRoles({ knownAt: { column: "at" } });
  const kr = tableRef("db", "kr", { k: t.UInt32, at: t.DateTime("UTC") }).groupBy("k").agg((w: Row) => ({ at: w.at.max() })).withRoles({ knownAt: { column: "at" } });
  assert.doesNotMatch(kl.join(kr, { on: "k", knownAt: "later" }).select("k", "at").sql().sql, SEMI_SQL);

  // Live ClickHouse L3 verification: rewritten vs unrewritten match identically on duplicate-key & unique-key tables.
  const db = getDb();
  db.exec("CREATE TABLE market.pl (k UInt32, a String, x Float64, extra UInt32) ENGINE = Memory");
  db.exec("CREATE TABLE market.pr (k UInt32, a String, y UInt8, extra UInt32) ENGINE = Memory");
  db.load("market.pl", [
    { k: 1, a: "l1", x: 10, extra: 100 },
    { k: 2, a: "l2", x: 20, extra: 200 },
    { k: 3, a: "l3", x: 30, extra: 300 },
  ]);
  db.load("market.pr", [
    { k: 1, a: "r1a", y: 5, extra: 11 },
    { k: 1, a: "r1b", y: 6, extra: 12 },
    { k: 2, a: "r2", y: 1, extra: 21 },
  ]);
  const pl = tableRef("market", "pl", { k: t.UInt32, a: t.String, x: t.Float64, extra: t.UInt32 });
  const pr = tableRef("market", "pr", { k: t.UInt32, a: t.String, y: t.UInt8, extra: t.UInt32 });
  const queries = [
    pl.join(pr.groupBy("k").agg((w: Row) => ({ maxY: w.y.max() })), { on: "k" }).filter((w: Row) => w.maxY.gt(2)).select("k", "x").sortBy("k"),
    pl.join(pr, { on: "k" }).select("k", "x").distinct().sortBy("k"),
    pl.join(pr, { on: "k" }).select("k", "x").sortBy("k"),
    pl.join(pr, { on: "k" }).select("k", "a_right").sortBy("k", "a_right"),
  ];
  for (const q of queries) {
    const onRows = db.run(q);
    const offRows = db.run({ sql: () => q.sql({ rewrites: false }) });
    assert.deepEqual(onRows, offRows);
  }
});

test("L13 [fixture]: pass 2 projection pushdown makes wide multi-stage chains ending in narrow select scale linearly instead of quadratically (#170, #268)", () => {
  const base = tableRef("db", "wide_chain", { id: t.UInt32 });
  const measure = (n: number) => {
    let f: Row = base;
    for (let i = 0; i < n; i++) f = f.sortBy("id").limit(1000).assign((w: Row) => ({ [`c_${i}`]: w.id.add(i) }));
    const narrow = f.select("id", `c_${n - 1}`);
    return { on: narrow.sql().sql.length, off: narrow.sql({ rewrites: false }).sql.length };
  };
  const m40 = measure(40);
  const m80 = measure(80);
  const m160 = measure(160);
  // Linear with Pass 2 (~2.0x per doubling) vs quadratic without Pass 2 (~4.0x per doubling).
  assert.ok(m80.on < 2.2 * m40.on, `40->80 on: ${m40.on} -> ${m80.on}`);
  assert.ok(m160.on < 2.2 * m80.on, `80->160 on: ${m80.on} -> ${m160.on}`);
  assert.ok(m160.off > 20 * m160.on, `expected >20x shrink at 160 steps: on=${m160.on}, off=${m160.off}`);
});

test("L3, S18 [fixture]: pass 2 pushes post-pipe filters past drop, rename, pure non-windowed project, and stacked windowed projections while keeping non-partition filters above windows (#395)", () => {
  const prices = tableRef("market", "pp_prices", { sym: t.String, ts: t.DateTime("UTC"), close: t.Float64 })
    .withRoles({ eventTime: "ts", entityKeys: ["sym"] })
    .expect(law.unique("sym", "ts"), { assume: true });
  const fut = tableRef("market", "pp_fut", { root: t.String, contract: t.String, ts: t.DateTime("UTC"), close: t.Float64 })
    .withRoles({ eventTime: "ts", entityKeys: ["root"] })
    .expect(law.unique("root", "ts"), { assume: true });
  const scanWhere = (tbl: string, sql: string): string => {
    const m = new RegExp(`FROM \`market\`\\.\`${tbl}\` AS _chdf_0([\\s\\S]*?)\\) AS _chdf_1`).exec(sql);
    return m ? m[1]! : "";
  };

  // 1. qf.realizedVol ends with drop() over two stacked windowed projects: sym and upper ts bound push all the way to the base scan.
  const rvSym = prices.pipe(qf.realizedVol({ price: "close", by: "sym", on: "ts", rows: 5 })).filter((w) => w.sym.eq("AAPL"));
  assert.match(scanWhere("pp_prices", rvSym.sql().sql), /WHERE \(_chdf_0\.`sym` = \{_chdf_p\d+:String\}\)/);
  assert.equal(scanWhere("pp_prices", rvSym.sql({ rewrites: false }).sql), "");
  assert.equal(rvSym.sql().planHash, rvSym.sql({ rewrites: false }).planHash);
  assert.deepEqual(mapFaults(rvSym.sql(), rvSym.toIR()), []);

  const rvSymTs = prices
    .pipe(qf.realizedVol({ price: "close", by: "sym", on: "ts", rows: 5 }))
    .filter((w) => w.sym.eq("AAPL").and(w.ts.le("2026-01-10T00:00:00Z")).and(w.close.gt(100)));
  const rvWhere = scanWhere("pp_prices", rvSymTs.sql().sql);
  assert.match(rvWhere, /_chdf_0\.`sym` = /);
  assert.match(rvWhere, /_chdf_0\.`ts` <= /);
  assert.doesNotMatch(rvWhere, /`close`/, "non-partition filter must never cross windowed project");
  assert.deepEqual(mapFaults(rvSymTs.sql(), rvSymTs.toIR()), []);

  // 2. qf.drawdown ends with pure non-windowed assign over a windowed project: sym pushes to base scan.
  const ddSym = prices.pipe(qf.drawdown({ value: "close", by: "sym", on: "ts" })).filter((w) => w.sym.eq("AAPL"));
  assert.match(scanWhere("pp_prices", ddSym.sql().sql), /WHERE \(_chdf_0\.`sym` = /);
  assert.deepEqual(mapFaults(ddSym.sql(), ddSym.toIR()), []);

  // 3. futures.continuousReturns stacks drop + pure assign + 3 windowed projects: root pushes all the way to base scan.
  const crRoot = fut.pipe(futures.continuousReturns({ close: "close", contract: "contract", by: "root", on: "ts" })).filter((w) => w.root.eq("ES"));
  assert.match(scanWhere("pp_fut", crRoot.sql().sql), /WHERE \(_chdf_0\.`root` = /);
  assert.deepEqual(mapFaults(crRoot.sql(), crRoot.toIR()), []);

  // 4. qf.volTargetWeights has a cross-sectional over({ by: ts }) window: sym filter MUST NOT cross it!
  const vtSym = prices.pipe(qf.volTargetWeights({ price: "close", by: "sym", on: "ts", rows: 5 })).filter((w) => w.sym.eq("AAPL"));
  assert.equal(scanWhere("pp_prices", vtSym.sql().sql), "", "sym filter must not cross cross-sectional ts-partitioned window");

  // 5. rename + drop above a windowed project still pushes partition filter down under original column name.
  const renWin = prices
    .assign((w) => ({ ma: w.close.mean().roll({ rows: 3, by: "sym", orderBy: "ts" }), scratch: w.close.add(1) }))
    .drop("scratch")
    .rename({ sym: "ticker" })
    .filter((w) => w.ticker.eq("AAPL"));
  assert.match(scanWhere("pp_prices", renWin.sql().sql), /WHERE \(_chdf_0\.`sym` = /);
  assert.deepEqual(mapFaults(renWin.sql(), renWin.toIR()), []);

  // 6. Live ClickHouse L3 verification: rewritten and rewrites: false produce identical rows across all packs.
  const db = getDb();
  db.exec("CREATE TABLE market.pp_prices (sym String, ts DateTime('UTC'), close Float64) ENGINE = Memory");
  db.load("market.pp_prices", [
    { sym: "AAPL", ts: "2026-01-01 00:00:00", close: 100 },
    { sym: "AAPL", ts: "2026-01-02 00:00:00", close: 105 },
    { sym: "AAPL", ts: "2026-01-03 00:00:00", close: 102 },
    { sym: "AAPL", ts: "2026-01-04 00:00:00", close: 110 },
    { sym: "MSFT", ts: "2026-01-01 00:00:00", close: 200 },
    { sym: "MSFT", ts: "2026-01-02 00:00:00", close: 210 },
    { sym: "MSFT", ts: "2026-01-03 00:00:00", close: 195 },
    { sym: "MSFT", ts: "2026-01-04 00:00:00", close: 205 },
  ]);
  db.exec("CREATE TABLE market.pp_fut (root String, contract String, ts DateTime('UTC'), close Float64) ENGINE = Memory");
  db.load("market.pp_fut", [
    { root: "ES", contract: "ESH26", ts: "2026-01-01 00:00:00", close: 5000 },
    { root: "ES", contract: "ESH26", ts: "2026-01-02 00:00:00", close: 5050 },
    { root: "ES", contract: "ESM26", ts: "2026-01-03 00:00:00", close: 5100 },
    { root: "NQ", contract: "NQH26", ts: "2026-01-01 00:00:00", close: 18000 },
    { root: "NQ", contract: "NQH26", ts: "2026-01-02 00:00:00", close: 18200 },
  ]);
  for (const q of [rvSym.sortBy("ts"), rvSymTs.sortBy("ts"), ddSym.sortBy("ts"), vtSym.sortBy("ts"), renWin.sortBy("ts"), crRoot.sortBy("ts")]) {
    assert.deepEqual(db.run(q), db.run({ sql: () => q.sql({ rewrites: false }) }));
  }
});


