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
import { testing } from "../src/rewrite.ts";
import { sourceKey } from "../src/sql.ts";
import { WRONG_REWRITES } from "./differential.ts";

const l = tableRef("db", "l", { k: t.UInt32, a: t.String, x: t.Float64, d: t.Decimal(9, 2) });
const r = tableRef("db", "r", { k: t.UInt32, a: t.String, y: t.UInt8 });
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
  // `rewrites` is true or false.
  assert.equal(refusal(() => (frame as unknown as { sql(o: unknown): unknown }).sql({ rewrites: "no" }))?.code, "E-TYPE");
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
