// Type inference verification (spec §6.1): test/typetable.ts walks spec/data/types.json
// and checks that TypeScript contracts, runtime inference, and ClickHouse DESCRIBE agree
// for every cell. The nightly conformance matrix runs this file against live servers as well.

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
 * Known server-contract disagreements, cell by cell. Each entry corresponds to `KNOWN`
 * in test/typetable.ts; affected cells throw E-CAPABILITY until resolved.
 *
 * Currently empty: the prior 40 cells were resolved by decisions/0026 (issue #87):
 * wide integers with floats (24), `neg` of UInt64/UInt128 (2), `pow` with wide base (4),
 * and `pow` with wide or Nullable exponent (10). Values are pinned in test/engine.test.ts.
 */
const DISAGREEING: Readonly<Record<string, readonly string[]>> = {};

/**
 * Specified but unimplemented cells: these throw E-CAPABILITY in every instance.
 */
const NOT_BUILT: readonly string[] = [
  // S14: decimal floordiv/mod remain deferred pending scale/overflow design (decisions/0045, point 7).
  "floordiv decimal",
  "mod decimal",
];

test("S14, S24 [fixture]: contracts, runtime type inference, and ClickHouse DESCRIBE agree across the type table", () => {
  assert.deepEqual(found.problems, []);
  // Every cell is accounted for, one way or another. Nothing is skipped.
  assert.deepEqual(
    { cells: found.cells, agree: found.agree, refused: found.refused, disagree: found.disagree, notBuilt: found.notBuilt },
    // 658 agreed and 130 were not built until decision 0045 lowered the numerics: the arithmetic, the quotient, the mean and the
    // widening of a decimal, and floordiv and mod of an integer and of a float, 128 cells, agree with the server in every instance.
    { cells: 896, agree: 786, refused: 108, disagree: 0, notBuilt: 2 },
  );
  assert.equal(found.agree + found.refused + found.disagree + found.notBuilt, found.cells);
  // 9 504 until decision 0037: an integer dividend of floordiv and mod takes a divisor of its own type and no other,
  // so the walk asks those cells with that divisor alone. The test below verifies every other divisor returns E-TYPE.
  assert.equal(found.instances, 7872, "expected exact instance count across all concrete server types and nullability combinations");
});

test("S14 [fixture]: integer floordiv and mod require a matching divisor type and reject mismatches with E-TYPE (decisions/0037)", () => {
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

test("§6.1: server-contract type disagreements match the exact expected allowlist", () => {
  const touched: Record<string, string[]> = {};
  for (const { id, cell } of found.disagreements) (touched[id] ??= []).push(cell);
  assert.deepEqual(touched, DISAGREEING);
  assert.deepEqual(Object.keys(DISAGREEING), KNOWN.map((entry) => entry.id), "every entry of KNOWN is enumerated here");
  const cells = new Set(Object.values(DISAGREEING).flat());
  assert.deepEqual([...found.verdicts].filter(([, verdict]) => verdict === "disagrees").map(([cell]) => cell).sort(), [...cells].sort());
  assert.equal(cells.size, 0);
});

test("§6.1: unimplemented type-table cells match NOT_BUILT and throw E-CAPABILITY", () => {
  assert.deepEqual([...found.verdicts].filter(([, verdict]) => verdict === "not built").map(([cell]) => cell).sort(), [...NOT_BUILT].sort());
  assert.equal(NOT_BUILT.length, 2);
});

test("§6.1: type-table census detects stale allowlist entries and unlisted server divergences", () => {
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

test("§6.1: inferred and described types are invariant to ClickHouse session settings (L9)", () => {
  // Where the server has them (§14): the baseline LTS has no `sql_compatible_division_for_integers`, and is walked under the rest.
  const off = db.existing(OFF_DEFAULT) as Settings;
  assert.ok(Object.keys(off).length >= 3, JSON.stringify(off));
  // By the server's own default, not the session's value: a profile of the nightly matrix may already have moved one.
  const defaults = Object.fromEntries(db.query(`SELECT name, default FROM system.settings WHERE name IN (${[...Object.keys(off), "enable_analyzer"].map((name) => `'${name}'`).join(", ")})`).map((row) => [row["name"], row["default"]]));
  assert.deepEqual(defaults, { ...Object.fromEntries(Object.keys(off).map((name) => [name, "0"])), enable_analyzer: "1" }, "each tested session setting should start from its server default");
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

test("§6.1: spec/data/types.json metadata matches current census results", () => {
  const file = JSON.parse(readFileSync(new URL("../spec/data/types.json", import.meta.url), "utf8")) as TypesFile;
  // Compare against the embedded engine baseline; nightly matrix servers must match every cell verdict.
  assert.deepEqual(
    file.established,
    { by: "test/typetable.ts", server: db.target.url ? file.established?.server : found.server, cells: found.cells, instances: found.instances, agree: found.agree, refused: found.refused, disagree: found.disagree, notBuilt: found.notBuilt },
    "types.json metadata is out of date; if this change is intended, run: node tools/data.ts --write",
  );
});
