// The budget gates (spec §3.2, §4.6; decisions 0010 and 0022), judged on numbers
// handed to them. One test measures, to show that both entry points are measured
// alike; nothing here writes to BUDGETS.md.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ENTRY_POINTS, bundleEntry, gzipBytes, heldCompilers, measureSize, parseBudgets, parseDiagnostics, pin, verdict, type Budget } from "../tools/budgets.ts";
import { CASES, wideTable } from "../tools/widecatalog.ts";

const stated = parseBudgets(readFileSync("BUDGETS.md", "utf8"));
const at = (id: string): Budget => stated.find((budget) => budget.id === id) ?? assert.fail(`BUDGETS.md has no row for ${id}`);
/** Every measured row at exactly what it states, and every ceiling far away: the day the pin was written. */
const asPinned = (): Record<string, number> =>
  Object.fromEntries(stated.map(({ id, pinned, margin }) => [id, id === "core.gzip.max" ? at("core.gzip").pinned : margin === "ceiling" ? pinned / 10 : pinned]));

test("budgets §3.2: BUDGETS.md states every number the gates hold, and passes at what it states", () => {
  // Deleting a row is not a way to pass. The floor compiler's two rows are the owner's to add (BUDGETS.md).
  const optional = ["types.floor.instantiations", "types.floor.seconds.max"];
  assert.deepEqual(stated.map(({ id }) => id).filter((id) => !optional.includes(id)).sort(), ["arrow.gzip", "core.gzip", "core.gzip.max", "guide.gzip", "local.gzip", "model.gzip", "packs.exact.gzip", "packs.ts.gzip", "sealed.gzip", "source.gzip", "types.current.instantiations", "types.current.seconds.max"]);
  for (const { id, pinned, margin } of stated) {
    assert.ok(Number.isFinite(pinned) && pinned > 0, `${id} is a number`);
    assert.ok(margin === "ceiling" || (margin > 0 && margin <= 0.1), `${id} has a margin of at most 10 %`);
  }
  // The core's size is below its ceiling in the document itself, whatever the code does.
  assert.ok(at("core.gzip").pinned < at("core.gzip.max").pinned);
  assert.deepEqual(verdict(stated, asPinned()).problems, []);
});

test("budgets §3.2: a core that grew past the margin fails, and one inside it passes", () => {
  const { pinned, margin } = at("core.gzip");
  assert.ok(margin !== "ceiling");
  const grown = Math.ceil(pinned * (1 + margin)) + 1;
  // The margin alone: against the rows as stated but with the ceiling above the grown core, so that only the margin can fail.
  // (The pin is within a tenth of the ceiling now, so the stated ceiling would fail too: that is the next case.)
  const roomy = stated.map((budget) => (budget.id === "core.gzip.max" ? { ...budget, pinned: Math.max(budget.pinned, grown + 1) } : budget));
  const worse = verdict(roomy, { ...asPinned(), "core.gzip": grown, "core.gzip.max": grown });
  assert.equal(worse.ok, false);
  assert.equal(worse.problems.length, 1);
  assert.match(worse.problems[0]!, /^core\.gzip: .* over the .* pinned in BUDGETS\.md/);
  // Past both the margin and the stated ceiling, both are reported.
  const past = Math.max(grown, at("core.gzip.max").pinned + 1);
  const both = verdict(stated, { ...asPinned(), "core.gzip": past, "core.gzip.max": past });
  assert.equal(both.ok, false);
  assert.equal(both.problems.length, 2, both.problems.join("; "));

  const inside = Math.floor(pinned * (1 + margin / 2));
  assert.equal(verdict(roomy, { ...asPinned(), "core.gzip": inside, "core.gzip.max": inside }).ok, true);
});

test("budgets §3.2: chdf/guide, chdf/source, chdf/arrow, chdf/model, chdf/sealed, chdf/packs/ts, chdf/packs/exact, and chdf/local are held like the core: grown past their margin they fail, and the core's rows do not hide them", () => {
  for (const id of ["guide.gzip", "source.gzip", "arrow.gzip", "model.gzip", "sealed.gzip", "packs.ts.gzip", "packs.exact.gzip", "local.gzip"] as const) {
    const { pinned, margin } = at(id);
    assert.equal(margin, 0.1);
    const grown = Math.ceil(pinned * (1 + margin)) + 1;
    const worse = verdict(stated, { ...asPinned(), [id]: grown });
    assert.equal(worse.ok, false);
    assert.equal(worse.problems.length, 1);
    const esc = id.replaceAll(".", "\\.");
    assert.match(worse.problems[0]!, new RegExp(`^${esc}: .* over the .* pinned in BUDGETS\\.md`));
    assert.equal(verdict(stated, { ...asPinned(), [id]: Math.floor(pinned * (1 + margin / 2)) }).ok, true);
    assert.match(verdict(stated, { ...asPinned(), [id]: Math.floor(pinned * (1 - margin)) - 1 }).problems.join("\n"), new RegExp(`^${esc}: .* under the .* pinned in BUDGETS\\.md`));
    const unmeasured = { ...asPinned() };
    delete unmeasured[id];
    assert.match(verdict(stated, unmeasured).problems.join("\n"), new RegExp(`^${esc}: BUDGETS\\.md states it, and no gate measures it`));
  }
  // Moving the guide and canonical source out did not move the core's ceiling (decisions 0022, 0066, 0076). Rulings did, from 30 kB: a ceiling moves by a decision record and in no other way
  // (decisions 0032, 0043, 0056, 0074, 0084 and 0095).
  assert.deepEqual(at("core.gzip.max"), { id: "core.gzip.max", pinned: 256_000, margin: "ceiling" });
});

test("budgets §3.2: every built entry point is measured by one method, and the core's ceiling reads the core alone", async () => {
  assert.deepEqual(ENTRY_POINTS, { core: "src/index.ts", guide: "src/guide.ts", source: "src/source.ts", arrow: "src/arrow.ts", model: "src/model.ts", sealed: "src/sealed.ts", "packs.ts": "src/packs/ts.ts", "packs.exact": "src/packs/exact.ts", local: "src/local.ts" });
  const [measured, guideBundle, packBundle] = await Promise.all([measureSize(), bundleEntry("guide"), bundleEntry("packs.ts")]);
  assert.deepEqual(Object.keys(measured).sort(), ["arrow.gzip", "core.gzip", "core.gzip.max", "guide.gzip", "local.gzip", "model.gzip", "packs.exact.gzip", "packs.ts.gzip", "sealed.gzip", "source.gzip"]);
  assert.equal(measured["core.gzip.max"], measured["core.gzip"]);
  for (const entry of ["core", "guide", "source", "arrow", "model", "sealed", "packs.ts", "packs.exact", "local"] as const) {
    assert.ok(Number.isInteger(measured[`${entry}.gzip`]) && measured[`${entry}.gzip`]! > 0, `${entry}.gzip is a positive integer`);
  }
  assert.equal(measured["guide.gzip"], gzipBytes(guideBundle.code));
  assert.equal(measured["packs.ts.gzip"], gzipBytes(packBundle.code));
});

test("budgets §3.2: a core over the ceiling fails even when the pin was moved to meet it", () => {
  const ceiling = at("core.gzip.max").pinned;
  const moved = stated.map((budget) => (budget.id === "core.gzip" ? { ...budget, pinned: ceiling + 1 } : budget));
  const result = verdict(moved, { ...asPinned(), "core.gzip": ceiling + 1, "core.gzip.max": ceiling + 1 });
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /^core\.gzip\.max: .* over the ceiling/);
});

test("budgets §4.6: more type instantiations than the margin allows fails, on any compiler that has a row", () => {
  const floor: Budget = { id: "types.floor.instantiations", pinned: 306622, margin: 0.05 };
  assert.deepEqual(heldCompilers(stated.filter(({ id }) => !id.startsWith("types.floor."))), ["current"]);
  assert.deepEqual(heldCompilers([...stated, floor]), ["current", "floor"]);
  assert.equal(verdict([floor], { [floor.id]: 306622 * 1.06 }).ok, false);
  for (const id of ["types.current.instantiations"]) {
    const { pinned, margin } = at(id);
    assert.ok(margin !== "ceiling");
    const worse = verdict(stated, { ...asPinned(), [id]: Math.ceil(pinned * (1 + margin)) + 1 });
    assert.equal(worse.ok, false);
    assert.match(worse.problems.join("\n"), new RegExp(`^${id.replaceAll(".", "\\.")}: .* over the`));
  }
});

test("budgets §4.6: a check slower than the ceiling fails, and one just under it does not", () => {
  const base = asPinned();
  for (const id of ["types.current.seconds.max"]) {
    const ceiling = at(id).pinned;
    assert.equal(verdict(stated, { ...base, [id]: ceiling + 0.01 }).ok, false);
    assert.equal(verdict(stated, { ...base, [id]: ceiling - 0.01 }).ok, true);
  }
});

test("budgets: a gain beyond the margin fails until it is pinned, so the gate holds it", () => {
  const { pinned, margin } = at("core.gzip");
  assert.ok(margin !== "ceiling");
  const smaller = Math.floor(pinned * (1 - margin)) - 1;
  const result = verdict(stated, { ...asPinned(), "core.gzip": smaller, "core.gzip.max": smaller });
  assert.equal(result.ok, false);
  assert.match(result.problems[0]!, /under the .* pinned in BUDGETS\.md/);
});

test("budgets: a row nobody measures and a measurement with no row both fail", () => {
  const base = asPinned();
  const { "types.current.instantiations": _dropped, ...fewer } = base;
  assert.match(verdict(stated, fewer).problems.join("\n"), /types\.current\.instantiations: BUDGETS\.md states it, and no gate measures it/);
  assert.match(verdict(stated, { ...base, "console.gzip": 1 }).problems.join("\n"), /console\.gzip: measured, and BUDGETS\.md has no row for it/);
});

test("budgets: pinning rewrites the measured rows of a document and leaves ceilings and prose alone", () => {
  const document = ["# Budgets", "", "| Budget | Pinned | Margin | What |", "| :-- | --: | --: | :-- |", "| `core.gzip` | 11 054 B | 10 % | The core |", "| `core.gzip.max` | 30 000 B | ceiling | Spec |", "| `types.current.instantiations` | 267 752 | 5 % | Wide |", "", "11 054 B is prose.", "```", "| `types.floor.instantiations` | 306 622 | 5 % | An example in a fence is not a row |", "```"].join("\n");
  const pinned = pin(document, { "core.gzip": 12345, "core.gzip.max": 12345, "types.current.instantiations": 1000000, "types.floor.instantiations": 1 });
  assert.match(pinned, /\| `types\.floor\.instantiations` \| 306 622 \| 5 % \|/);
  assert.deepEqual(parseBudgets(pinned), [
    { id: "core.gzip", pinned: 12345, margin: 0.1 },
    { id: "core.gzip.max", pinned: 30000, margin: "ceiling" },
    { id: "types.current.instantiations", pinned: 1000000, margin: 0.05 },
  ]);
  assert.match(pinned, /\| `core\.gzip` \| 12 345 B \| 10 % \| The core \|/);
  assert.match(pinned, /^11 054 B is prose\.$/m);
  assert.equal(pin(pinned, { "core.gzip": 12345 }), pinned);
});

test("budgets §4.6: the wide-catalog program is the same bytes every time, and as wide as it says", () => {
  assert.equal(wideTable(400, "x"), wideTable(400, "x"));
  assert.equal(wideTable(1600, "x").match(/^ {2}\w+: t\./gm)?.length, 1600 + 6 + 3); // the wide table, then quotes and refs
  assert.deepEqual(CASES.map(({ name }) => name), ["baseline", "table-50", "table-400", "table-1600", "catalog-300x40", "catalog-3000x40", "hints-5x200"]);
});

test("budgets: the diagnostics of both compilers are read alike, and an error is not a measurement", () => {
  const current = parseDiagnostics("Types:           74881\nInstantiations: 268877\nMemory used:    95143K\nCheck time:     0.360s\nTotal time:     0.457s\n");
  const floor = parseDiagnostics("Types:                       70569\nInstantiations:             303195\nMemory used:               143305K\nCheck time:                  1.52s\nTotal time:                  1.89s\n");
  assert.deepEqual([current.instantiations, current.checkSeconds, current.memoryKB, current.errors], [268877, 0.36, 95143, ""]);
  assert.deepEqual([floor.instantiations, floor.checkSeconds, floor.memoryKB, floor.errors], [303195, 1.52, 143305, ""]);
  assert.match(parseDiagnostics("a.ts(1,1): error TS2322: no\n").errors, /TS2322/);
});
