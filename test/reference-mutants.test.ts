// Compiler mutant search & shrink against the reference interpreter (spec §14, "Property-based"),
// split into its own database-isolated file (`ref_mut`) so it runs concurrently with
// `test/reference.test.ts` and `test/reference-m2.test.ts` on both embedded chdb and
// live ClickHouse HTTP servers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { ChdfError } from "../src/index.ts";
import { Lab, MUTANTS, joinSample, numericSample, reductionSample, sample } from "./differential.ts";
import { show, shrink, sizeOf, type Case } from "./generate.ts";

const CASES = Number(process.env["CHDF_REFERENCE_CASES"] ?? 250);
const DB = "ref_mut";
const lab = new Lab(new Engine(), { database: DB });

/**
 * Each mutant is found within this many generated cases, and shrunk to a plan of at most this many verbs over at most
 * this many rows. The bound is the per-commit sample: a long run (CHDF_REFERENCE_CASES) searches as far as it goes.
 */
const FOUND_WITHIN = Math.max(250, CASES);
const VERBS_AT_MOST = 3;
const ROWS_AT_MOST = 2;
/**
 * Mutants the search does not find within the per-commit bound, with the case that first shows each. Reported, not
 * removed: a run of that many cases must find it, and a run that finds it sooner fails until this says so.
 */
const FOUND_LATER: Readonly<Record<string, number>> = {
  // The guard of cov and corr counted over one argument shows only where a group has two values of it and fewer than two pairs:
  // the long run finds it (decision 0041).
  "joint-per-leaf": 869,
};

test("differential testing catches every seeded SQL compiler mutant and shrinks it to a minimal plan", () => {
  const found: string[] = [];
  const missed: string[] = [];
  const sqlOf = (c: Case): string => lab.compile(c).compiled.sql;
  // Whether the run holds every setting a mutant names as harmless, read from the server through the run's profile.
  const settingValues = new Map<string, string | null>();
  const settingOf = (name: string): string | null => {
    if (!settingValues.has(name)) {
      settingValues.set(name, lab.engine.query("SELECT value FROM system.settings WHERE name = {name:String}", { name })[0]?.["value"] ?? null);
    }
    return settingValues.get(name)!;
  };
  const holds = (settings: Readonly<Record<string, string>>): boolean =>
    Object.entries(settings).every(([name, value]) => settingOf(name) === value);
  const harmless: string[] = [];
  // Whether the server is that version or later.
  const version = lab.engine.version().split(".").map(Number);
  const from = (least: readonly number[]): boolean => {
    for (let i = 0; i < least.length; i++) if ((version[i] ?? 0) !== least[i]) return (version[i] ?? 0) > least[i]!;
    return true;
  };
  /** Shrink predicate that short-circuits before hitting the engine when the mutant leaves the SQL untouched. */
  const failsMutant = (mutate: (sql: string) => string, checkClean = false) => (x: Case): boolean => {
    let compiledSql: string;
    try {
      compiledSql = lab.compile(x).compiled.sql;
    } catch (error) {
      if (error instanceof ChdfError || error instanceof TypeError || (error instanceof Error && error.message.startsWith("unbound: "))) return false;
      throw error;
    }
    if (mutate(compiledSql) === compiledSql) return false;
    if (checkClean && lab.check(x).kind !== "agree") return false;
    return lab.check(x, mutate).kind === "disagree";
  };

  for (const mutant of MUTANTS) {
    const silent = (mutant.harmlessUnder !== undefined && holds(mutant.harmlessUnder)) || (mutant.harmlessFrom !== undefined && from(mutant.harmlessFrom));
    let hit: { seed: number; c: Case } | undefined;
    for (let seed = 1; seed <= FOUND_WITHIN && !hit; seed++) {
      // The cases without their tails, which are the cases this search ran over before tails were drawn: a tail exists for staging
      // (decision 0039), and one that reduces every row can hide what the chain before it shows, which is not what this measures.
      // Each seed five ways: as the generator drew it before decision 0041 added its reductions and decision 0045 its numerics,
      // where every earlier mutant was found; as it draws now; as one reduction of its table by what decision 0041 lowered
      // (`reductionCase`); as one step over a table of numbers by what decision 0045 lowered (`numericCase`); and as a join of its
      // table with itself (`joinCase`, decision 0050).
      for (const c of [sample(seed, { tails: false, reductions: false, numerics: false, tablePrefix: "b_" }, "before"), sample(seed, { tails: false }, "base"), reductionSample(seed), numericSample(seed), joinSample(seed)]) {
        if (!c) continue;
        // A case the mutation does not touch cannot show it, and is not sent.
        const sql = sqlOf(c);
        if (!hit && mutant.mutate(sql) !== sql && lab.check(c, mutant.mutate).kind === "disagree") {
          // A disagreement shared by the unmutated compiler is a real defect, not the mutant.
          const itself = lab.check(c);
          assert.notEqual(itself.kind, "disagree", `unmutated compiler disagreed at case ${seed} while testing mutant ${mutant.id}: ${itself.kind === "disagree" ? itself.what : ""}\n${show(c)}`);
          hit = { seed, c };
        }
      }
    }
    if (silent) {
      // Under these settings the mutated SQL is equivalent: any disagreement is unexpected.
      assert.equal(hit, undefined, `${mutant.id} is expected harmless ${mutant.harmlessFrom ? `from ${mutant.harmlessFrom.join(".")}` : `under ${JSON.stringify(mutant.harmlessUnder)}`}, but triggered a disagreement at case ${hit?.seed}`);
      harmless.push(mutant.id);
      continue;
    }
    if (!hit) {
      missed.push(mutant.id);
      continue;
    }
    // Shrunk on an isolated table name (`_s`) so shrinking never evicts the cached full table `hit.c.table`.
    // Verify the shrunk case still isolates the mutant (unmutated compiler agrees).
    const start: Case = { ...hit.c, table: `${hit.c.table}_s` };
    let least = shrink(start, failsMutant(mutant.mutate), 200);
    if (lab.check(least).kind !== "agree") least = shrink(start, failsMutant(mutant.mutate, true), 200);
    const { verbs, rows } = sizeOf(least);
    found.push(`${mutant.id} (${mutant.rule}): case ${hit.seed}, ${verbs} verbs, ${rows} rows`);
    assert.ok(verbs <= VERBS_AT_MOST && rows <= Math.max(ROWS_AT_MOST, mutant.rows?.least ?? 0), `${mutant.id} (${mutant.bug}) was found at case ${hit.seed} and shrunk only to ${verbs} verbs over ${rows} rows:\n${show(least)}`);
    assert.equal(lab.check(least, mutant.mutate).kind, "disagree", mutant.id);
    assert.equal(lab.check(least).kind, "agree", mutant.id);
  }
  // On ClickHouse >= 26.12, -0 == 0 is fixed natively in hash joins, so join-float-bits only triggers on rare both-sides NaN joins (>2000 seeds); NaN != NaN remains pinned in test/engine.test.ts:638,665.
  const expectedMissed = Object.keys(FOUND_LATER).filter((id) => FOUND_LATER[id]! > FOUND_WITHIN);
  const actualMissed = from([26, 12]) ? missed.filter((id) => id !== "join-float-bits") : missed;
  assert.deepEqual(actualMissed, expectedMissed, `found: ${found.join("; ")}`);
  assert.ok(MUTANTS.length - missed.length - harmless.length >= 5, "at least five distinct mutants should be caught");
  assert.ok(new Set(MUTANTS.map((mutant) => mutant.id)).size === MUTANTS.length && Object.keys(FOUND_LATER).every((id) => MUTANTS.some((mutant) => mutant.id === id)));
  if (process.env["CHDF_REFERENCE_REPORT"]) console.log([...found, ...harmless.map((id) => `${id}: harmless under this run, correctly skipped`)].join("\n"));
});
