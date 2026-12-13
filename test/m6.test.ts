// Milestone M6 (1.0) readiness tests (decision 0149, #462):
// verifies L17 (SemVer & deprecation policy), L18 (SECURITY.md policy),
// L20 (release CI E2E/packaging/conformance gates), and --at M6 readiness audit.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseLaws, readLaws, suite } from "../tools/laws.ts";

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

test("L17 [fixture]: docs/semver.md is published, linked from README/CHANGELOG/spec, and classifies every package.json export", () => {
  const semver = read("docs/semver.md");
  const pkg = JSON.parse(read("package.json")) as { exports: Record<string, unknown>; engines: { node: string } };
  const readme = read("README.md");
  const changelog = read("CHANGELOG.md");
  const spec = read("spec/spec.md");

  assert.match(readme, /docs\/semver\.md/);
  assert.match(changelog, /docs\/semver\.md/);
  assert.match(spec, /docs\/semver\.md/);

  const exportKeys = Object.keys(pkg.exports);
  assert.equal(exportKeys.length, 17);
  for (const key of exportKeys) {
    const pkgSubpath = key === "." ? "@chdf/chdf" : `@chdf/chdf/${key.slice(2)}`;
    assert.ok(semver.includes(`\`${pkgSubpath}\``), `docs/semver.md must classify ${pkgSubpath}`);
  }

  for (const term of [
    "Stable",
    "Experimental",
    "`chdf` CLI",
    "`spec/contracts.ts`",
    "`ErrorCode`",
    "`CompiledQuery.sql`",
    "`planHash`",
    "`compilerVersion`",
    "migrateManifest",
    "chdf seal --prune",
    "22.18",
    "5.0",
    "tsgo",
    "26.8 LTS",
    "@deprecated",
    "one minor release",
    "next major release",
  ]) {
    assert.ok(semver.includes(term), `docs/semver.md missing required section/term: ${term}`);
  }
});

test("L18 [fixture]: SECURITY.md defines active supported versions, reporting SLAs, and L8/L11 deployment boundaries", () => {
  const security = read("SECURITY.md");
  for (const required of [
    "## Supported versions",
    "## Reporting a vulnerability",
    "## Response SLA",
    "72 hours",
    "7 days",
    "createSealedHandler()",
    "requiredFilters",
    "L8",
    "L11",
  ]) {
    assert.ok(security.includes(required), `SECURITY.md missing required policy text: ${required}`);
  }
});

test("L20 [fixture]: CI workflows enforce Playground E2E, VSIX packaging, cross-OS tarball smoke, and release conformance", () => {
  const ci = read(".github/workflows/ci.yml");
  const release = read(".github/workflows/release.yml");

  assert.match(ci, /demo\/e2e\.py --offline/);
  assert.match(ci, /tools\/smoke-tarball\.ts/);
  assert.match(ci, /vsce@[\d.]+ package/);
  assert.match(ci, /macos-latest/);
  assert.match(ci, /windows-latest/);
  assert.match(ci, /needs:\s*\[static,\s*demo,\s*packaging,\s*smoke-os,\s*tests\]/);

  assert.match(release, /npm run gates/);
  assert.match(release, /tools\/build\.ts --verify/);
  assert.match(release, /tools\/smoke-tarball\.ts --skip-build/);
  assert.match(release, /uses:\s*\.\/\.github\/workflows\/nightly\.yml/);
});

test("§14, §15 [fixture]: LAWS.md enforces M5 currently while --at M6 flags only unfinished M6 rows", () => {
  const lawsText = readLaws();
  const parsed = parseLaws(lawsText);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.closed, "M5");

  const m6Rows = parsed.laws.filter((law) => law.due === "M6");
  assert.deepEqual(m6Rows.map((law) => law.id), ["L16", "L17", "L18", "L19", "L20"]);

  const passingAllThroughM5PlusL17L18L20 = parsed.laws
    .filter((law) => law.id === law.target && law.id !== "L16" && law.id !== "L19")
    .flatMap((law) => law.evidence.map((level, i) => `✔ ${law.id} [${level}]: check ${i} (1.0ms)`))
    .join("\n");

  const atM5 = suite(lawsText, passingAllThroughM5PlusL17L18L20);
  assert.equal(atM5.ok, true, atM5.report);

  const atM6 = suite(lawsText, passingAllThroughM5PlusL17L18L20, { at: "M6" });
  assert.equal(atM6.ok, false);
  assert.deepEqual(
    atM6.verdicts.filter((v) => v.dueNow && !v.checked).map((v) => v.id),
    ["L16", "L19"],
  );
});
