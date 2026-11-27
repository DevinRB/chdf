// "The type chdf infers for an expression is the type the server gives it."
//
// The type table of spec §6.1, held on the embedded engine on every commit:
// test/typetable.ts walks spec/data/types.json and, for every cell, compares
// what the contracts say, what the library infers and what DESCRIBE answers for
// the SQL the compiler emitted. This file pins what that walk must find.
//
// The nightly matrix (tools/conformance.ts) runs this file on the reference
// servers too: `new Engine()` is whichever engine the environment names.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { ChdfError, t, tableRef } from "../src/index.ts";
import type { TypesFile } from "../tools/data.ts";
import { KNOWN, census, prepare, type Describer, type Known, type Settings } from "./typetable.ts";

const db = new Engine();
prepare(db);
const found = census(db);

const NARROW = ["int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"];
const INTS = [...NARROW.slice(0, 4), "int128", "int256", ...NARROW.slice(4), "uint128", "uint256"];

/**
 * THE KNOWN DISAGREEMENTS, cell by cell: where ClickHouse contradicts the
 * contracts. Each line is an entry of `KNOWN` in test/typetable.ts, which says
 * what each side answers, and the cells of types.json it touches. In every one
 * of them the library refuses by name, and the owner decides which side moves.
 *
 * A cell is listed here if and only if the walk finds it disagreeing. A line is
 * never deleted to get to green: it goes when the contracts or the server move.
 *
 * None stands. The forty cells that were here went by the owner's six rulings
 * (issue #87, decisions/0026): an integer of 128 bits or more beside a float
 * (24 cells), `neg` of UInt64 and of UInt128 (2), `pow` of a base of 128 bits
 * or more (4), and `pow` under an exponent of 128 bits or more or a Nullable
 * one (10). The values of each are pinned in test/engine.test.ts.
 */
const DISAGREEING: Readonly<Record<string, readonly string[]>> = {};

/**
 * Specified and not built: these refuse by name (E-CAPABILITY) in every
 * instance, so the server was not asked and nothing here is checked.
 */
const NOT_BUILT: readonly string[] = [
  // S13: exact decimal arithmetic widens its operands first, and that lowering is not built.
  ...["add", "sub", "mul", "div"].flatMap((op) => [...INTS.map((int) => `${op} ${int} decimal`), ...INTS.map((int) => `${op} decimal ${int}`), `${op} decimal decimal`]),
  // S13: which decimal is the next wider one is not specified.
  "widen decimal",
  // S13: the mean of a decimal stays a decimal, and the server's avg does not.
  "mean decimal",
  // S14: NULL on a zero divisor, never an exception. The lowering is not built.
  ...["floordiv", "mod"].flatMap((op) => [...INTS, "float", "decimal"].map((type) => `${op} ${type}`)),
];

test("S14, S24 [fixture]: in every cell of the type table, the contracts, the library and the server's DESCRIBE give one type", () => {
  assert.deepEqual(found.problems, []);
  // Every cell is accounted for, one way or another. Nothing is skipped.
  assert.deepEqual(
    { cells: found.cells, agree: found.agree, refused: found.refused, disagree: found.disagree, notBuilt: found.notBuilt },
    { cells: 896, agree: 658, refused: 108, disagree: 0, notBuilt: 130 },
  );
  assert.equal(found.agree + found.refused + found.disagree + found.notBuilt, found.cells);
  // 9 504 until decision 0037: an integer dividend of floordiv and mod takes a divisor of its own type and no other,
  // so the walk asks those cells with that divisor alone. The test below holds every other divisor to E-TYPE.
  assert.equal(found.instances, 7872, "each cell in every server type its keys stand for, with each operand Nullable and not");
});

test("S14 [fixture]: an integer's floordiv and mod take a divisor of the integer's own type, and any other is E-TYPE at plan compile (decisions/0037)", () => {
  const types = [...INTS.map((key) => key.replace(/^u?int/, (prefix) => (prefix === "uint" ? "UInt" : "Int"))), "Float32", "Float64", "Decimal(18, 4)"];
  const specs = t as unknown as Record<string, { readonly text: string }>;
  const spec = (text: string): unknown => (text.startsWith("Decimal") ? t.Decimal(18, 4) : specs[text]!);
  const frame = tableRef("x", "divisors", Object.fromEntries(types.map((text, i) => [`c${i}`, spec(text)])) as never) as unknown as { c: Record<string, Record<string, (other: unknown) => unknown>> };
  const outcomes: string[] = [];
  types.forEach((dividend, i) => {
    if (!/Int/.test(dividend)) return;
    types.forEach((divisor, j) => {
      for (const op of ["floordiv", "mod"]) {
        let outcome = "built";
        try {
          frame.c[`c${i}`]![op]!(frame.c[`c${j}`]);
        } catch (error) {
          outcome = error instanceof ChdfError ? error.code : String(error);
        }
        if (outcome !== (i === j ? "built" : "E-TYPE")) outcomes.push(`${op}(${dividend}, ${divisor}): ${outcome}`);
      }
    });
    // A literal takes the dividend's type (S23), so it is a divisor of that type.
    for (const op of ["floordiv", "mod"]) frame.c[`c${i}`]![op]!(3);
  });
  assert.deepEqual(outcomes, []);
});

test("§6.1: the cells where the server contradicts the contracts are the listed ones, and no others", () => {
  const touched: Record<string, string[]> = {};
  for (const { id, cell } of found.disagreements) (touched[id] ??= []).push(cell);
  assert.deepEqual(touched, DISAGREEING);
  assert.deepEqual(Object.keys(DISAGREEING), KNOWN.map((entry) => entry.id), "every entry of KNOWN is enumerated here");
  const cells = new Set(Object.values(DISAGREEING).flat());
  assert.deepEqual([...found.verdicts].filter(([, verdict]) => verdict === "disagrees").map(([cell]) => cell).sort(), [...cells].sort());
  assert.equal(cells.size, 0);
});

test("§6.1: the cells that are specified and not built are the listed ones, and each refuses by name", () => {
  assert.deepEqual([...found.verdicts].filter(([, verdict]) => verdict === "not built").map(([cell]) => cell).sort(), [...NOT_BUILT].sort());
  assert.equal(NOT_BUILT.length, 130);
});

test("§6.1: the walk fails when a listed cell starts agreeing, and when an unlisted one disagrees", () => {
  // The server, with one answer changed. Nothing else can show that the list is closed.
  const answering = (change: (sql: string, type: string) => string): Describer => ({
    exec: (statement) => db.exec(statement),
    version: () => db.version(),
    query: (sql, params) => db.query(sql, params).map((row) => (typeof row["type"] === "string" ? { ...row, type: change(sql, row["type"]) } : row)),
  });
  const negation = (engine: Describer, listed?: readonly Known[]): readonly string[] => census(engine, {}, (instance) => instance.op === "neg", listed).problems;
  assert.deepEqual(negation(db), []);

  // An entry that is out of date: neg of UInt64 as it was listed until decisions/0026, when the server alone gave Int64.
  // The cell is built now and the three agree in it, so the entry fails. (No entry stands, so one is supplied.)
  const stale: Known = { id: "neg-uint64", ops: ["neg"], where: "UInt64", match: (a) => a.key === "uint64", contracts: "int128", server: "Int64", sql: "negate(a)" };
  const agreeing = negation(db, [stale]);
  assert.match(agreeing.join("\n"), /^neg\(UInt64\): listed as the known disagreement neg-uint64, and the library infers Int128 where it must refuse by name\nneg\(Nullable\(UInt64\)\): listed as the known disagreement neg-uint64, and the library infers Nullable\(Int128\) where it must refuse by name$/);
  assert.equal(agreeing.length, 2);

  // negate(Int8) stops being Int8: a divergence nobody listed.
  const diverging = negation(answering((_, type) => (type === "Int8" ? "Int16" : type)));
  assert.match(diverging.join("\n"), /^neg\(Int8\): the library infers Int8, and the server says Int16\./);
  assert.equal(diverging.length, 1);
});

/**
 * The session settings that could change the type of an expression, by the
 * lowering each could reach. Every one is moved off its default at once, under
 * the analyzer and without it, and every cell is walked again.
 */
const OFF_DEFAULT: Settings = {
  // `/` is lowered so that this cannot make an integer quotient of it (S14).
  sql_compatible_division_for_integers: 1,
  // `sum` is never NULL and `mean` always may be (S4), whatever this says of an empty input.
  aggregate_functions_null_for_empty: 1,
  // `widen` is a conversion that keeps Nullable, where CAST follows this setting.
  cast_keep_nullable: 1,
  data_type_default_nullable: 1,
};

test("§6.1: no session setting moves a described type (L9), with the analyzer and without it", () => {
  // Where the server has them (§14): the baseline LTS has no `sql_compatible_division_for_integers`, and is walked under the rest.
  const off = db.existing(OFF_DEFAULT) as Settings;
  assert.ok(Object.keys(off).length >= 3, JSON.stringify(off));
  // By the server's own default, not the session's value: a profile of the nightly matrix may already have moved one.
  const defaults = Object.fromEntries(db.query(`SELECT name, default FROM system.settings WHERE name IN (${[...Object.keys(off), "enable_analyzer"].map((name) => `'${name}'`).join(", ")})`).map((row) => [row["name"], row["default"]]));
  assert.deepEqual(defaults, { ...Object.fromEntries(Object.keys(off).map((name) => [name, "0"])), enable_analyzer: "1" }, "each setting below is moved off its default");
  const summary = ({ cells, agree, refused, disagree, notBuilt }: typeof found): object => ({ cells, agree, refused, disagree, notBuilt });
  // Every cell, in every server type, with its operands all Nullable and all not. The two mixtures add
  // nothing a setting could reach, and leaving them out halves the cost of asking twice more.
  const uniform = (instance: { a: { nullable: boolean }; b?: { nullable: boolean } }): boolean => instance.b === undefined || instance.b.nullable === instance.a.nullable;
  for (const settings of [off, { ...off, enable_analyzer: 0 }]) {
    const moved = census(db, settings, uniform);
    assert.deepEqual(moved.problems, [], JSON.stringify(settings));
    assert.deepEqual(summary(moved), summary(found), JSON.stringify(settings));
  }
});

test("§6.1: types.json cites this run: the engine, and what it found in each cell", () => {
  const file = JSON.parse(readFileSync(new URL("../spec/data/types.json", import.meta.url), "utf8")) as TypesFile;
  // The run it cites is the embedded engine's, on every commit. A server of the nightly matrix is another engine,
  // and is held to everything that run found: the same cells, in the same standing.
  assert.deepEqual(
    file.established,
    { by: "test/typetable.ts", server: db.target.url ? file.established?.server : found.server, cells: found.cells, instances: found.instances, agree: found.agree, refused: found.refused, disagree: found.disagree, notBuilt: found.notBuilt },
    "the run types.json cites is not this one. If the engine or the table moved and that is intended: node tools/data.ts --write",
  );
});
