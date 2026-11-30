// Pass 2 and the kernel check (issue #35; spec §10, §3.5; LAWS L3; decisions/0052).
//
//   - Pass 2 moves the predicates of a filter that reads a join into the join's inputs where that keeps the rows, and nowhere else.
//   - The source map still speaks of the chain as written: a moved predicate maps to its filter, at its filter's position.
//   - `sql({ rewrites: false })` skips pass 2 and nothing else.
//   - The kernel binds what pass 2 gives and confirms the schema, the roles, the parameters and the ledger: a deliberately wrong
//     rewrite is E-INTERNAL.
//
// That the two forms give the same rows is held on generated plans in test/reference.test.ts (L3 [property]).

import assert from "node:assert/strict";
import { test } from "node:test";
import { ChdfError, law, param, t, tableRef } from "../src/index.ts";
import { bind, confirm } from "../src/bind.ts";
import { pushIntoJoin, reads, testing, type Rule } from "../src/rewrite.ts";
import { sourceKey } from "../src/sql.ts";
import { WRONG_REWRITES } from "./differential.ts";
import { engine } from "./fixture.ts";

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

test("L3 [fixture]: pass 2 moves a predicate that reads one side of a join into that side, where the rows stay the same, and nowhere else", () => {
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
  assert.notEqual(JSON.parse(placed(l.join(r, { on: "k" }).filter((row: Row) => row.d.widen().gt(row.d)))).left, "", "nor one of 38 digits or fewer");
});

test("L3, S6 [fixture]: after a join that takes the later of the two knownAt columns, a predicate on the left side's column stays after the join, which wrote the later there, and one on the right side's still moves (#246)", () => {
  const kl = tableRef("db", "kl", { k: t.UInt32, at: t.DateTime("UTC"), x: t.Float64 }).withRoles({ knownAt: { column: "at" } });
  const kr = tableRef("db", "kr", { k: t.UInt32, at: t.DateTime("UTC"), y: t.UInt8 }).withRoles({ knownAt: { column: "at" } });
  for (const how of ["inner", "left"] as const) {
    const moved = JSON.parse(placed(kl.join(kr, { on: "k", how, knownAt: "later" }).filter((w: Row) => [w.at.ge("2026-01-01T00:00:00Z"), w.x.gt(1), w.at_right.ge("2026-01-01T00:00:00Z")])));
    assert.equal(moved.left, "(_chdf_0.`x` > {_chdf_p0:Float64})", how);
    assert.equal(moved.right, how === "inner" ? "(_chdf_1.`at` >= {_chdf_p1:DateTime('UTC')})" : "", how);
    assert.match(moved.after, how === "inner" ? /^\(greatest\(_chdf_\d\.`_chdf_l1`, _chdf_\d\.`_chdf_r1`\) >= \{_chdf_p2:DateTime\('UTC'\)\}\)$/ : /^\(if\(.*greatest.*\) >= \{_chdf_p1:DateTime\('UTC'\)\}\) AND /, how);
  }
  // Without the later of the two, the left side's column is its own, and its predicate moves.
  assert.match(JSON.parse(placed(kl.join(kr, { on: "k" }).filter((w: Row) => w.at.ge("2026-01-01T00:00:00Z")))).left, /_chdf_0\.`at` >= /);
});

test("L3 [fixture]: in the source map (§10) a moved predicate maps to its filter, at its filter's position, and the plan's hash is the plan as written", () => {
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
  // `rewrites` is true or false; `now` is an instant with its zone (S15, #229); a codec other than the one reported is not built, and
  // refuses by name (#202, finding 6).
  const sql = (options: unknown) => refusal(() => (frame as unknown as { sql(o: unknown): unknown }).sql(options));
  assert.equal(sql({ rewrites: "no" })?.code, "E-TYPE");
  assert.equal(sql({ now: "2026-01-01T00:00:00Z" }), undefined);
  assert.match(sql({ now: "2026-01-01 00:00:00" })?.message ?? "", /^E-TYPE: "2026-01-01 00:00:00" has no zone designator/);
  assert.match(sql({ codec: "arrow_uncompressed" })?.message ?? "", /^E-CAPABILITY: sql\(\{ codec: "arrow_uncompressed" \}\)/);
  assert.equal(sql({ codec: 42 })?.code, "E-CAPABILITY");
  assert.equal(sql({ codec: "json_compact" }), undefined);
});

/** Every entry of the source map with pass 2 has the position, as written, of the entry at its path without it. */
function sameVerbs(frame: { sql(options?: { rewrites?: boolean }): { map: readonly { path: readonly (string | number)[]; verb: number }[] } }, what: string): void {
  const written = new Map(frame.sql({ rewrites: false }).map.map((entry) => [JSON.stringify(entry.path), entry.verb]));
  const moved = frame.sql().map;
  assert.ok(moved.length > 0, what);
  for (const entry of moved) assert.equal(entry.verb, written.get(JSON.stringify(entry.path)), `${what}: ${JSON.stringify(entry.path)}`);
}

test("L3 [fixture]: a chain pass 2 made longer or shorter keeps its positions as written, on a join's right side and down a left one (#202, finding 2)", () => {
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

test("L3, S26 [fixture]: an optional parameter inside arithmetic in a predicate after a join compiles with pass 2 as without it, bound, omitted or left for whoever runs it, and moves (#202, finding 1)", () => {
  const optional = { lhs: param.optional("p", t.UInt32), rhs: param.optional("q", t.UInt8) };
  for (const how of ["inner", "left", "semi", "anti"] as const) {
    const left = l.join(r, { on: "k", how }).filter((w: Row) => w.k.add(optional.lhs).gt(1));
    for (const [what, frame] of [["unbound", left], ["bound", left.bind({ p: 2 })], ["omitted", left.bind({ p: undefined })]] as const) {
      assert.equal(refusal(() => frame.sql()), undefined, `${how}, ${what}`);
      assert.equal(JSON.parse(placed(frame)).left === "", what === "omitted", `${how}, ${what}: the criterion moves, or is removed`);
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

test("L3 [fixture]: under several rules, each predicate a later rule moves maps to its place in the filter as written (#202, finding 4)", () => {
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

test("L3 [fixture]: the parameters a query reports are in the order of the plan as written, with pass 2 as without it (#202, finding 5)", () => {
  const frame = l.join(r, { on: "k", where: (_ll: Row, rr: Row) => rr.y.gt(param("late", t.UInt8)) }).filter((w: Row) => [w.x.add(w.y.widen()).gt(param("q", t.Float64)), w.x.gt(param("early", t.Float64))]);
  for (const bound of [frame, frame.bind({ late: 1, q: 2, early: 3 })]) {
    const [on, off] = [bound.sql(), bound.sql({ rewrites: false })];
    assert.match(JSON.parse(placed(bound)).left, /\{early:Float64\}/);
    assert.deepEqual(on.params.map((p) => p.name), off.params.map((p) => p.name));
    assert.deepEqual(on.unbound.map((p) => p.name), off.unbound.map((p) => p.name));
  }
  assert.deepEqual(frame.sql().unbound.map((p) => p.name), ["late", "q", "early"]);
});

test("L3, S13 [fixture]: a predicate that can fail stays after an inner join, where the plan as written answers when the server keeps filters where they are written; a rule that moved it would make that query fail", () => {
  const db = engine();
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

test("L13 [fixture]: pass 2 costs what pass 1 does, a constant for each node: doubling the joins and filters, or the depth of a predicate, doubles the work (#202, finding 3)", () => {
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

test("L3 [fixture]: a deliberately wrong rewrite is caught as E-INTERNAL where it changes what no rewrite may change; one that changes only the rows is the differential run's to catch", () => {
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
  assert.match(under("into the right side of a left join, which becomes inner")!.message, /^E-INTERNAL: Pass 2 changed the schema of the plan: .*"y","UInt8",true.* became .*"y","UInt8",false/);
  assert.equal(under("into the right side of a left join, which becomes inner")!.suggestion, "Report it with the plan from toIR(): this is a defect in chdf, not in the chain.");
  // A predicate moved to a side that does not have its column: the plan pass 2 gave does not bind.
  assert.match(under("into the wrong side")!.message, /^E-INTERNAL: Pass 2 gave a plan the kernel refuses \(E-NAME: /);
  // A predicate on the right side moved into the right side of a left join keeps the schema, the roles, the parameters and the
  // ledger: the kernel lets it through, and it writes other rows (test/reference.test.ts finds it).
  assert.equal(under("into the right side of a left join"), undefined);
});

test("L3 [fixture]: the kernel's check after pass 2 compares the schema, the roles, the parameters and the ledger, and not the positions of verbs", () => {
  const sources = new Map([[sourceKey("db", "l"), (l as unknown as { cols: readonly unknown[] }).cols as never]]);
  const bound = (frame: { toIR(): { root: unknown } }, bindings = new Map<string, unknown>()) => bind(frame.toIR().root as never, sources, bindings);
  const plain = l.filter((row: Row) => row.x.gt(1));
  const same = (a: ReturnType<typeof bound>, b: ReturnType<typeof bound>): string | undefined => refusal(() => confirm(a, b))?.message;
  assert.equal(same(bound(plain), bound(l.filter((row: Row) => row.x.gt(2)))), undefined);
  assert.match(same(bound(plain), bound(plain.select("k", "x")))!, /^E-INTERNAL: Pass 2 changed the schema of the plan/);
  assert.match(same(bound(plain), bound(l.withRoles({ entityKeys: ["k"] }).filter((row: Row) => row.x.gt(1))))!, /^E-INTERNAL: Pass 2 changed the roles of the plan/);
  assert.match(same(bound(plain), bound(plain.expect(law.unique("k"), { assume: true })))!, /^E-INTERNAL: Pass 2 changed the ledger of the plan/);
  const withParam = l.filter((row: Row) => row.x.gt(param("p", t.Float64)));
  assert.match(same(bound(withParam, new Map([["p", 1]])), bound(withParam, new Map([["p", 2]])))!, /^E-INTERNAL: Pass 2 changed the parameters of the plan/);
  // A position on the chain is not compared: the same drop of a role, reported at another verb, is the same.
  const measured = l.withRoles({ measures: [["x", { kind: "additive" }]] });
  assert.equal(same(bound(measured.filter((row: Row) => row.k.gt(1)).distinct()), bound(measured.distinct().filter((row: Row) => row.k.gt(1)))), undefined);
});
