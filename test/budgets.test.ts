// Unit tests for budget gates (spec §3.2, §4.6; decisions 0010, 0022).
// Exercises pure budget logic with synthetic measurements plus one live bundle-size check; never modifies BUDGETS.md.

import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build as esbuild } from "esbuild";
import { ENTRY_POINTS, bundleCoreTypical, bundleEntry, guideTypesTrimPlugin, gzipBytes, heldCompilers, measureSize, parseBudgets, parseDiagnostics, pin, verdict, verifyPackTreeShaking, wkGeoJsonStubPlugin, type Budget } from "../tools/budgets.ts";
import { CASES, wideTable } from "../tools/widecatalog.ts";

const stated = parseBudgets(readFileSync("BUDGETS.md", "utf8"));
const at = (id: string): Budget => stated.find((budget) => budget.id === id) ?? assert.fail(`BUDGETS.md has no row for ${id}`);
/** Baseline measurement matching every pinned value with ceilings well below their limits. */
const asPinned = (): Record<string, number> =>
  Object.fromEntries(stated.map(({ id, pinned, margin }) => [id, id === "core.gzip.max" ? at("core.gzip").pinned : margin === "ceiling" ? pinned / 10 : pinned]));

test("budgets §3.2: BUDGETS.md contains all required budget rows and passes at pinned values", () => {
  // Removing a row must fail the test. Floor-compiler rows are optional (BUDGETS.md).
  const optional = ["types.floor.instantiations", "types.floor.seconds.max"];
  assert.deepEqual(
    stated.map(({ id }) => id).filter((id) => !optional.includes(id)).sort(),
    [
      "arrow.gzip",
      "core.gzip",
      "core.gzip.max",
      "core.typical.gzip",
      "guide.gzip",
      "guide.gzip.max",
      "packs.analytics.gzip",
      "packs.futures.gzip",
      "packs.genai.gzip",
      "packs.macro.gzip",
      "packs.ops.gzip",
      "packs.otel.gzip",
      "packs.qf.gzip",
      "packs.qf.single.gzip",
      "packs.qf.single.gzip.max",
      "sealed.gzip",
      "types.current.instantiations",
      "types.current.seconds.max",
    ],
  );
  // Pinned core, typical core, guide, and tree-shaken single-fn pack bundle sizes must remain below their ceilings.
  assert.ok(at("core.typical.gzip").pinned < at("core.gzip").pinned);
  assert.ok(at("core.gzip").pinned < at("core.gzip.max").pinned);
  assert.ok(at("guide.gzip").pinned < at("guide.gzip.max").pinned);
  assert.ok(at("packs.qf.single.gzip").pinned < at("packs.qf.single.gzip.max").pinned);
  // Synthesize measurements equal to every pinned value: the full stated table must pass.
  const asPinned = (): Record<string, number> => Object.fromEntries(stated.map(({ id, pinned }) => [id, pinned]));
  assert.deepEqual(verdict(stated, asPinned()).problems, []);
});

test("budgets §3.2: core bundle growth fails past its margin and passes within it", () => {
  const { pinned, margin } = at("core.gzip");
  assert.ok(margin !== "ceiling");
  const grown = Math.ceil(pinned * (1 + margin)) + 1;
  // Test margin failure in isolation by raising the ceiling above `grown`.
  const roomy = stated.map((budget) => (budget.id === "core.gzip.max" ? { ...budget, pinned: Math.max(budget.pinned, grown + 1) } : budget));
  const worse = verdict(roomy, { ...asPinned(), "core.gzip": grown, "core.gzip.max": grown });
  assert.equal(worse.ok, false);
  assert.equal(worse.problems.length, 1);
  assert.match(worse.problems[0]!, /^core\.gzip: .* over pinned .* in BUDGETS\.md/);
  // Exceeding both margin and ceiling reports both failures.
  const past = Math.max(grown, at("core.gzip.max").pinned + 1);
  const both = verdict(stated, { ...asPinned(), "core.gzip": past, "core.gzip.max": past });
  assert.equal(both.ok, false);
  assert.equal(both.problems.length, 2, both.problems.join("; "));

  const inside = Math.floor(pinned * (1 + margin / 2));
  assert.equal(verdict(roomy, { ...asPinned(), "core.gzip": inside, "core.gzip.max": inside }).ok, true);
});

test("budgets §3.2: typical core and all subpath entry points enforce ±10% size margins independently of full core", () => {
  for (const id of [
    "core.typical.gzip",
    "guide.gzip",
    "arrow.gzip",
    "sealed.gzip",
    "packs.qf.gzip",
    "packs.qf.single.gzip",
    "packs.macro.gzip",
    "packs.futures.gzip",
    "packs.otel.gzip",
    "packs.analytics.gzip",
    "packs.genai.gzip",
    "packs.ops.gzip",
  ] as const) {
    const { pinned, margin } = at(id);
    assert.equal(margin, 0.1);
    const grown = Math.ceil(pinned * (1 + margin)) + 1;
    const worse = verdict(stated, { ...asPinned(), [id]: grown });
    assert.equal(worse.ok, false);
    assert.equal(worse.problems.length, 1);
    const esc = id.replaceAll(".", "\\.");
    assert.match(worse.problems[0]!, new RegExp(`^${esc}: .* over pinned .* in BUDGETS\\.md`));
    assert.equal(verdict(stated, { ...asPinned(), [id]: Math.floor(pinned * (1 + margin / 2)) }).ok, true);
    assert.match(verdict(stated, { ...asPinned(), [id]: Math.floor(pinned * (1 - margin)) - 1 }).problems.join("\n"), new RegExp(`^${esc}: .* under pinned .* in BUDGETS\\.md`));
    const unmeasured = { ...asPinned() };
    delete unmeasured[id];
    assert.match(verdict(stated, unmeasured).problems.join("\n"), new RegExp(`^${esc}: listed in BUDGETS\\.md but not measured by any gate`));
  }
  // Core, guide, and pack single-fn ceilings change only via explicit decision records (decisions 0032, 0043, 0056, 0074, 0084, 0095, 0112, 0144, 0145, 0162, 0250, 0264).
  assert.deepEqual(at("core.gzip.max"), { id: "core.gzip.max", pinned: 560_000, margin: "ceiling" });
  assert.deepEqual(at("guide.gzip.max"), { id: "guide.gzip.max", pinned: 64_000, margin: "ceiling" });
  assert.deepEqual(at("packs.qf.single.gzip.max"), { id: "packs.qf.single.gzip.max", pinned: 40_000, margin: "ceiling" });
});

test("budgets §3.2: measureSize() bundles every entry point uniformly and sets ceiling keys", async () => {
  assert.deepEqual(ENTRY_POINTS, {
    core: "src/index.ts",
    guide: "src/guide.ts",
    arrow: "src/arrow.ts",
    sealed: "src/sealed.ts",
    "packs.qf": "src/packs/qf.ts",
    "packs.macro": "src/packs/macro.ts",
    "packs.futures": "src/packs/futures.ts",
    "packs.otel": "src/packs/otel.ts",
    "packs.analytics": "src/packs/analytics.ts",
    "packs.genai": "src/packs/genai.ts",
    "packs.ops": "src/packs/ops.ts",
  });
  const [measured, typicalBundle, guideBundle, sealedBundle, arrowBundle] = await Promise.all([measureSize(), bundleCoreTypical(), bundleEntry("guide"), bundleEntry("sealed"), bundleEntry("arrow")]);
  assert.deepEqual(Object.keys(measured).sort(), [
    "arrow.gzip",
    "core.gzip",
    "core.gzip.max",
    "core.typical.gzip",
    "guide.gzip",
    "guide.gzip.max",
    "packs.analytics.gzip",
    "packs.futures.gzip",
    "packs.genai.gzip",
    "packs.macro.gzip",
    "packs.ops.gzip",
    "packs.otel.gzip",
    "packs.qf.gzip",
    "packs.qf.single.gzip",
    "packs.qf.single.gzip.max",
    "sealed.gzip",
  ]);
  assert.equal(measured["core.gzip.max"], measured["core.gzip"]);
  assert.equal(measured["guide.gzip.max"], measured["guide.gzip"]);
  assert.equal(measured["packs.qf.single.gzip.max"], measured["packs.qf.single.gzip"]);
  for (const entry of Object.keys(ENTRY_POINTS)) {
    assert.ok(Number.isInteger(measured[`${entry}.gzip`]) && measured[`${entry}.gzip`]! > 0, `${entry}.gzip must be a positive integer`);
  }
  assert.equal(measured["core.typical.gzip"], gzipBytes(typicalBundle.code));
  assert.ok(measured["core.typical.gzip"]! < measured["core.gzip"]!, "typical core import must tree-shake smaller than full core");
  assert.ok(measured["packs.qf.single.gzip"]! < measured["packs.qf.gzip"]! * 0.6, "single-function qf import must tree-shake significantly smaller than full qf pack");
  assert.equal(measured["guide.gzip"], gzipBytes(guideBundle.code));
  assert.equal(measured["sealed.gzip"], gzipBytes(sealedBundle.code));
  assert.equal(measured["arrow.gzip"], gzipBytes(arrowBundle.code));
});

test("budgets §3.2: exceeding core.gzip.max ceiling fails even when core.gzip pin is raised", () => {
  const ceiling = at("core.gzip.max").pinned;
  const moved = stated.map((budget) => (budget.id === "core.gzip" ? { ...budget, pinned: ceiling + 1 } : budget));
  const result = verdict(moved, { ...asPinned(), "core.gzip": ceiling + 1, "core.gzip.max": ceiling + 1 });
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /^core\.gzip\.max: .* exceeds ceiling/);
});

test("budgets §4.6: exceeding type-instantiation margin fails for every gated compiler", () => {
  const floor: Budget = { id: "types.floor.instantiations", pinned: 306622, margin: 0.05 };
  assert.deepEqual(heldCompilers(stated.filter(({ id }) => !id.startsWith("types.floor."))), ["current"]);
  assert.deepEqual(heldCompilers([...stated, floor]), ["current", "floor"]);
  assert.equal(verdict([floor], { [floor.id]: 306622 * 1.06 }).ok, false);
  for (const id of ["types.current.instantiations"]) {
    const { pinned, margin } = at(id);
    assert.ok(margin !== "ceiling");
    const worse = verdict(stated, { ...asPinned(), [id]: Math.ceil(pinned * (1 + margin)) + 1 });
    assert.equal(worse.ok, false);
    assert.match(worse.problems.join("\n"), new RegExp(`^${id.replaceAll(".", "\\.")}: .* over pinned`));
  }
});

test("budgets §4.6: type-check duration fails above ceiling and passes below it", () => {
  const base = asPinned();
  for (const id of ["types.current.seconds.max"]) {
    const ceiling = at(id).pinned;
    assert.equal(verdict(stated, { ...base, [id]: ceiling + 0.01 }).ok, false);
    assert.equal(verdict(stated, { ...base, [id]: ceiling - 0.01 }).ok, true);
  }
});

test("budgets: size reduction below lower margin fails until re-pinned", () => {
  const { pinned, margin } = at("core.gzip");
  assert.ok(margin !== "ceiling");
  const smaller = Math.floor(pinned * (1 - margin)) - 1;
  const result = verdict(stated, { ...asPinned(), "core.gzip": smaller, "core.gzip.max": smaller });
  assert.equal(result.ok, false);
  assert.match(result.problems[0]!, /under pinned .* in BUDGETS\.md/);
});

test("budgets: unmeasured budget rows and unbudgeted measurements both fail", () => {
  const base = asPinned();
  const { "types.current.instantiations": _dropped, ...fewer } = base;
  assert.match(verdict(stated, fewer).problems.join("\n"), /types\.current\.instantiations: listed in BUDGETS\.md but not measured by any gate/);
  assert.match(verdict(stated, { ...base, "console.gzip": 1 }).problems.join("\n"), /console\.gzip: measured by a gate but missing from BUDGETS\.md/);
});

test("budgets: pin() updates measured rows while leaving ceilings, prose, and code blocks untouched", () => {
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

test("budgets §4.6: wide-catalog benchmark generator is deterministic and produces expected column counts", () => {
  assert.equal(wideTable(400, "x"), wideTable(400, "x"));
  assert.equal(wideTable(1600, "x").match(/^ {2}\w+: t\./gm)?.length, 1600 + 6 + 3); // 1600 columns plus quotes and refs
  assert.deepEqual(CASES.map(({ name }) => name), ["baseline", "table-50", "table-400", "table-1600", "catalog-300x40", "catalog-3000x40", "hints-5x200"]);
});

test("budgets: parseDiagnostics() handles both current and floor tsc outputs and captures TS errors", () => {
  const current = parseDiagnostics("Types:           74881\nInstantiations: 268877\nMemory used:    95143K\nCheck time:     0.360s\nTotal time:     0.457s\n");
  const floor = parseDiagnostics("Types:                       70569\nInstantiations:             303195\nMemory used:               143305K\nCheck time:                  1.52s\nTotal time:                  1.89s\n");
  assert.deepEqual([current.instantiations, current.checkSeconds, current.memoryKB, current.errors], [268877, 0.36, 95143, ""]);
  assert.deepEqual([floor.instantiations, floor.checkSeconds, floor.memoryKB, floor.errors], [303195, 1.52, 143305, ""]);
  assert.match(parseDiagnostics("a.ts(1,1): error TS2322: no\n").errors, /TS2322/);
});

test("budgets §3.2, L10 [fixture]: built dist/packs/*.js bundles tree-shake single-export imports cleanly and detect dynamic-shape leaks (#668)", async () => {
  const root = process.cwd();
  const tmp = mkdtempSync(join(tmpdir(), "chdf-pack-shake-"));
  try {
    copyFileSync(resolve(root, "package.json"), join(tmp, "package.json"));
    await esbuild({
      entryPoints: {
        index: resolve(root, "src/index.ts"),
        guide: resolve(root, "src/guide.ts"),
        "guide/packs": resolve(root, "src/guide-packs.ts"),
        arrow: resolve(root, "src/arrow.ts"),
        sealed: resolve(root, "src/sealed.ts"),
        seal: resolve(root, "src/seal.ts"),
        "packs/qf": resolve(root, "src/packs/qf.ts"),
        "packs/otel": resolve(root, "src/packs/otel.ts"),
        "packs/macro": resolve(root, "src/packs/macro.ts"),
        "packs/futures": resolve(root, "src/packs/futures.ts"),
        "packs/analytics": resolve(root, "src/packs/analytics.ts"),
        "packs/genai": resolve(root, "src/packs/genai.ts"),
        "packs/ops": resolve(root, "src/packs/ops.ts"),
        chdb: resolve(root, "src/chdb.ts"),
        sources: resolve(root, "src/sources.ts"),
        io: resolve(root, "src/io.ts"),
        cli: resolve(root, "src/cli.ts"),
      },
      outdir: join(tmp, "dist"),
      chunkNames: "chunks/[name]-[hash]",
      bundle: true,
      splitting: true,
      format: "esm",
      target: "es2022",
      platform: "neutral",
      mainFields: ["module", "main"],
      external: ["node:*", "chdb"],
      plugins: [guideTypesTrimPlugin, wkGeoJsonStubPlugin],
      logLevel: "silent",
    });

    const results = await verifyPackTreeShaking(tmp);
    assert.equal(results.length, 7);
    const qf = results.find((r) => r.pack === "qf")!;
    assert.ok(qf.singleGzip < 40_000, `built dist/packs/qf.js { sharpe } must stay < 40 KB gzip, got ${qf.singleGzip} B`);
    assert.ok(qf.singleGzip < qf.fullGzip * 0.6, `built dist/packs/qf.js { sharpe } (${qf.singleGzip} B) must tree-shake < 60% of full (${qf.fullGzip} B)`);
    const genai = results.find((r) => r.pack === "genai")!;
    assert.ok(genai.singleGzip < 10_000, `built dist/packs/genai.js { genaiRoles } must stay < 10 KB gzip, got ${genai.singleGzip} B`);

    // Inject a synthetic dynamic `.join(" ")` registration into the temporary `dist/packs/qf.js`
    // and confirm `verifyPackTreeShaking()` rejects and names the leaked registration.
    const qfPath = join(tmp, "dist", "packs", "qf.js");
    const qfSrc = readFileSync(qfPath, "utf8");
    writeFileSync(
      qfPath,
      qfSrc.replace(
        "var sharpe =",
        'var SYNTHETIC_KEYS = ["a", "b"];\nvar syntheticLeak = /* @__PURE__ */ takes("qf.syntheticLeak", `1 ${SYNTHETIC_KEYS.join(" ")}`, () => 1);\nvar sharpe =',
      ),
      "utf8",
    );
    await assert.rejects(() => verifyPackTreeShaking(tmp), /leaked unused pack registrations: qf\.syntheticLeak/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
