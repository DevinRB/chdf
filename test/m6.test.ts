// Milestone M6 (1.0) readiness tests (decision 0149, #462):
// verifies L17 (SemVer & deprecation policy), L18 (SECURITY.md policy),
// L19 (VitePress docs site & per-error-code URLs), L20 (release CI E2E/packaging/conformance gates),
// and --at M6 readiness audit.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { generateDocs } from "../site/generate.ts";
import { checkLinks } from "../tools/check-links.ts";
import { parseLaws, readLaws, suite } from "../tools/laws.ts";

const root = new URL("../", import.meta.url);
const rootDir = resolve(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

const SUBPATHS_MANIFEST = (
  JSON.parse(read("spec/data/subpaths.json")) as {
    readonly subpaths: readonly { readonly subpath: string; readonly importPath: string; readonly pack?: string; readonly kind: string }[];
  }
).subpaths;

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
  assert.deepEqual([...exportKeys].sort(), SUBPATHS_MANIFEST.map((s) => s.subpath).sort());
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

test("L19 [fixture]: VitePress docs generator and build cover all subpaths in subpaths.json, all packs, and every code in spec/data/errors.json", async () => {
  const pkg = JSON.parse(read("package.json")) as { exports: Record<string, { types: string }> };
  const errorsFile = JSON.parse(read("spec/data/errors.json")) as {
    codes: Record<string, { when: string; fix: string }>;
  };
  const fixesFile = JSON.parse(read("spec/data/fixes.json")) as Record<string, string>;
  const packDocsFile = JSON.parse(read("spec/data/pack-docs.json")) as {
    packs: Record<string, { summary: string; signature: string }>;
  };
  const vpConfig = read("site/.vitepress/config.mts");
  const pagesYml = read(".github/workflows/pages.yml");
  const ciYml = read(".github/workflows/ci.yml");

  assert.match(vpConfig, /base:\s*"\/chdf\/"/);
  assert.match(vpConfig, /srcDir:\s*"\.\/generated"/);
  assert.match(vpConfig, /outDir:\s*"\.\/dist"/);
  assert.match(vpConfig, /provider:\s*"local"/);
  assert.match(vpConfig, /link:\s*"\/play\/",\s*target:\s*"_self"/);
  assert.match(pagesYml, /npm run docs:build/);
  assert.match(pagesYml, /cp -R demo\/dist\/\. site\/dist\/play\//);
  assert.match(ciYml, /npm run docs:build/);

  const res = await generateDocs();
  assert.equal(res.subpaths.length, Object.keys(pkg.exports).length);
  assert.equal(res.subpaths.length, SUBPATHS_MANIFEST.length);
  assert.deepEqual(res.packNames, ["qf", "macro", "futures", "otel", "analytics", "genai", "ops"]);

  const allCodes = Object.keys(errorsFile.codes);
  assert.equal(allCodes.length, 53);
  assert.deepEqual(res.errorCodes, allCodes);

  const indexMd = read("site/generated/index.md");
  assert.match(indexMd, /\/guide\/quickstart/);
  assert.match(indexMd, /\/play\//);
  assert.match(indexMd, /\/api\//);
  assert.match(indexMd, /\/errors\//);

  const apiIndexMd = read("site/generated/api/index.md");
  for (const sp of res.subpaths) {
    assert.ok(apiIndexMd.includes(`(/api/${sp.slug})`), `api/index.md missing link for ${sp.importPath}`);
    const apiPage = read(`site/generated/api/${sp.slug}.md`);
    assert.ok(apiPage.includes(sp.importPath), `api/${sp.slug}.md missing subpath heading`);
  }

  for (const ns of res.packNames) {
    const packMd = read(`site/generated/packs/${ns}.md`);
    const members = Object.keys(packDocsFile.packs).filter((k) => k.startsWith(`${ns}.`));
    assert.ok(members.length > 0, `expected pack-docs entries for ${ns}`);
    for (const member of members) {
      assert.ok(packMd.includes(`\`${member}\``), `packs/${ns}.md missing helper ${member}`);
    }
  }

  const errorsIndexMd = read("site/generated/errors/index.md");
  for (const code of allCodes) {
    assert.ok(errorsIndexMd.includes(`(/errors/${code})`), `errors/index.md missing link for ${code}`);
    const codeMd = read(`site/generated/errors/${code}.md`);
    assert.ok(codeMd.includes(`# \`${code}\``), `errors/${code}.md missing heading`);
    assert.ok(codeMd.replaceAll("\\_", "_").includes(fixesFile[code]!), `errors/${code}.md missing fix guidance`);
  }

  const exampleSlugs = [
    "node-quickstart",
    "mcp-analytics-agent",
    "ddl-and-writes",
    "react-sealed-cursors",
    "nextjs-sealed-gateway",
    "cloudflare-worker",
    "chdb-parquet",
    "arrow-python",
    "grafana-and-dbt",
    "object-storage",
  ];
  const examplesIndexMd = read("site/generated/examples/index.md");
  for (const slug of exampleSlugs) {
    assert.ok(examplesIndexMd.includes(`(/examples/${slug})`), `examples/index.md missing link for ${slug}`);
    assert.ok(existsSync(resolve(rootDir, `site/generated/examples/${slug}.md`)), `missing examples/${slug}.md`);
  }

  // M-35 (#671) + Wave E4 (#737): generated guide, CLI, sidebar & pack docs stay in sync with Waves B–D
  const allCliCommands = [
    "init",
    "pull",
    "diff",
    "migrate",
    "seed",
    "seal",
    "check",
    "doctor",
    "info",
    "describe",
    "head",
    "run",
    "query",
    "repl",
    "mcp",
    "explain",
    "top",
    "audit",
    "guide",
  ];
  const quickstartMd = read("site/generated/guide/quickstart.md");
  const cliMd = read("site/generated/guide/cli.md");
  for (const cmd of allCliCommands) {
    assert.ok(quickstartMd.includes(`\`${cmd}\``), `guide/quickstart.md missing CLI command \`${cmd}\``);
    assert.ok(cliMd.includes(`## \`chdf ${cmd}\``), `guide/cli.md missing \`chdf ${cmd}\` section`);
  }
  assert.doesNotMatch(quickstartMd, /\bnpx\s+chdf\b/, "guide/quickstart.md must not use unscoped npx chdf");
  assert.doesNotMatch(cliMd, /\bnpx\s+chdf\b/, "guide/cli.md must not use unscoped npx chdf");

  const waveGuideSlugs = [
    "auto-hydration",
    "mcp-and-ai",
    "writes-and-materialized-views",
    "ddl-and-migrations",
    "sealed-rest-streaming-react",
  ];
  const sidebarJson = read("site/generated/sidebar.json");
  for (const slug of waveGuideSlugs) {
    assert.ok(existsSync(resolve(rootDir, `site/generated/guide/${slug}.md`)), `missing guide/${slug}.md`);
    assert.ok(sidebarJson.includes(`"/guide/${slug}"`), `sidebar.json missing /guide/${slug}`);
    const md = read(`site/generated/guide/${slug}.md`);
    assert.doesNotMatch(md, /\bnpx\s+chdf\b/, `guide/${slug}.md must not use unscoped npx chdf`);
  }
  for (const slug of exampleSlugs) {
    assert.ok(sidebarJson.includes(`"/examples/${slug}"`), `sidebar.json missing /examples/${slug}`);
  }

  const conceptsMd = read("site/generated/guide/concepts.md");
  for (const term of [
    "toLocal(rows",
    "quantiles",
    "topK",
    "windowFunnel",
    "latestBy()",
    "asofJoin(right, opts?)",
    "@chdf/chdf/mcp",
    "@chdf/chdf/ddl",
    "@chdf/chdf/react",
    ".after(cursor)",
    "Connection.insert",
    "synthesizeBackfill",
  ]) {
    assert.ok(conceptsMd.includes(term), `guide/concepts.md missing ${term}`);
  }
  const migrationMd = read("site/generated/guide/migration-from-sql.md");
  assert.ok(migrationMd.includes("toLocal(rows"), "guide/migration-from-sql.md missing toLocal(rows)");
  assert.ok(migrationMd.includes(".latestBy()"), "guide/migration-from-sql.md missing zero-arg .latestBy()");
  const packsIndexMd = read("site/generated/packs/index.md");
  assert.match(packsIndexMd, /Dual-Mode Calling/i);
  assert.ok(packsIndexMd.includes("drawdown(bars,"), "packs/index.md should demonstrate direct pack calling");
  assert.ok(packsIndexMd.includes(".pipe(qf.drawdown("), "packs/index.md should demonstrate curried .pipe() calling");

  // AI / LLM discovery hooks (`llms.txt` & `llms-full.txt`)
  assert.match(indexMd, /\/chdf\/llms\.txt/);
  assert.match(indexMd, /\/chdf\/llms-full\.txt/);
  const mcpGuideMd = read("site/generated/guide/mcp-and-ai.md");
  assert.match(mcpGuideMd, /\/chdf\/llms\.txt/);
  assert.match(mcpGuideMd, /\/chdf\/llms-full\.txt/);

  const genLlmsPath = resolve(rootDir, "site/generated/public/llms.txt");
  const genLlmsFullPath = resolve(rootDir, "site/generated/public/llms-full.txt");
  assert.ok(existsSync(genLlmsPath), "site/generated/public/llms.txt missing");
  assert.ok(existsSync(genLlmsFullPath), "site/generated/public/llms-full.txt missing");
  const genLlms = readFileSync(genLlmsPath, "utf8");
  const genLlmsFull = readFileSync(genLlmsFullPath, "utf8");
  assert.ok(genLlms.trim().length > 0, "llms.txt must be non-empty");
  assert.ok(genLlmsFull.trim().length > genLlms.trim().length, "llms-full.txt must expand beyond llms.txt");

  for (const sp of res.subpaths) {
    assert.ok(genLlms.includes(sp.importPath), `llms.txt missing subpath ${sp.importPath}`);
    assert.ok(genLlmsFull.includes(sp.importPath), `llms-full.txt missing subpath ${sp.importPath}`);
    assert.ok(genLlms.includes(`https://devinrb.github.io/chdf/api/${sp.slug}`), `llms.txt missing API URL for ${sp.importPath}`);
  }
  for (const slug of exampleSlugs) {
    assert.ok(genLlms.includes(`https://devinrb.github.io/chdf/examples/${slug}`), `llms.txt missing example URL for ${slug}`);
  }
  for (const keyToken of ["mcp", "llms-full.txt", "chdf://guide/summary", "L8", "L10", "L11", "L12", "L15", "https://devinrb.github.io/chdf/play/", "https://devinrb.github.io/chdf/errors/"]) {
    assert.ok(genLlms.includes(keyToken), `llms.txt missing ${keyToken}`);
  }
  for (const cmd of allCliCommands) {
    assert.ok(genLlmsFull.includes(`### chdf ${cmd}`), `llms-full.txt missing CLI section for ${cmd}`);
  }
  for (const ns of res.packNames) {
    assert.ok(genLlmsFull.includes(`@chdf/chdf/packs/${ns} (`), `llms-full.txt missing registered pack docs for ${ns}`);
  }
  assert.ok(genLlmsFull.includes("chdf://guide/summary"), "llms-full.txt missing chdf://guide/summary");
  assert.ok(genLlmsFull.includes("mcp"), "llms-full.txt missing mcp");

  const verifyDist = process.env["CHDF_VERIFY_DOCS_DIST"] === "1" || existsSync(resolve(rootDir, "site/dist/index.html"));
  if (verifyDist) {
    assert.ok(existsSync(resolve(rootDir, "site/dist/index.html")), "site/dist/index.html missing");
    assert.ok(existsSync(resolve(rootDir, "site/dist/errors/index.html")), "site/dist/errors/index.html missing");
    assert.ok(existsSync(resolve(rootDir, "site/dist/api/index.html")), "site/dist/api/index.html missing");
    assert.ok(existsSync(resolve(rootDir, "site/dist/examples/index.html")), "site/dist/examples/index.html missing");
    const distLlmsPath = resolve(rootDir, "site/dist/llms.txt");
    const distLlmsFullPath = resolve(rootDir, "site/dist/llms-full.txt");
    assert.ok(existsSync(distLlmsPath), "site/dist/llms.txt missing");
    assert.ok(existsSync(distLlmsFullPath), "site/dist/llms-full.txt missing");
    const distLlms = readFileSync(distLlmsPath, "utf8");
    const distLlmsFull = readFileSync(distLlmsFullPath, "utf8");
    assert.ok(distLlms.trim().length > 0, "site/dist/llms.txt must be non-empty");
    assert.ok(distLlmsFull.trim().length > 0, "site/dist/llms-full.txt must be non-empty");
    for (const sp of res.subpaths) {
      assert.ok(distLlms.includes(sp.importPath), `site/dist/llms.txt missing subpath ${sp.importPath}`);
      assert.ok(distLlmsFull.includes(sp.importPath), `site/dist/llms-full.txt missing subpath ${sp.importPath}`);
    }
    for (const keyToken of ["mcp", "llms-full.txt", "chdf://guide/summary"]) {
      assert.ok(distLlms.includes(keyToken), `site/dist/llms.txt missing ${keyToken}`);
    }
    assert.ok(distLlmsFull.includes("mcp"), "site/dist/llms-full.txt missing mcp");
    assert.ok(distLlmsFull.includes("chdf://guide/summary"), "site/dist/llms-full.txt missing chdf://guide/summary");
    for (const slug of waveGuideSlugs) {
      assert.ok(
        existsSync(resolve(rootDir, `site/dist/guide/${slug}.html`)),
        `built HTML missing for guide ${slug}: site/dist/guide/${slug}.html`,
      );
    }
    for (const slug of exampleSlugs) {
      assert.ok(
        existsSync(resolve(rootDir, `site/dist/examples/${slug}.html`)),
        `built HTML missing for example ${slug}: site/dist/examples/${slug}.html`,
      );
    }
    for (const sp of res.subpaths) {
      assert.ok(
        existsSync(resolve(rootDir, `site/dist/api/${sp.slug}.html`)),
        `built HTML missing for subpath ${sp.importPath}: site/dist/api/${sp.slug}.html`,
      );
    }
    for (const ns of res.packNames) {
      assert.ok(
        existsSync(resolve(rootDir, `site/dist/packs/${ns}.html`)),
        `built HTML missing for pack ${ns}: site/dist/packs/${ns}.html`,
      );
    }
    for (const code of allCodes) {
      assert.ok(
        existsSync(resolve(rootDir, `site/dist/errors/${code}.html`)),
        `built HTML missing for error/advisory code ${code}: site/dist/errors/${code}.html`,
      );
    }
    const linkCheck = checkLinks();
    assert.deepEqual(linkCheck.violations, [], `broken links found: ${JSON.stringify(linkCheck.violations)}`);
  }
});

test("L20 [fixture]: CI workflows enforce Playground E2E, docs build, VSIX packaging, cross-OS tarball smoke, and release conformance", () => {
  const ci = read(".github/workflows/ci.yml");
  const release = read(".github/workflows/release.yml");

  assert.match(ci, /demo\/e2e\.py --offline/);
  assert.match(ci, /npm run docs:build/);
  assert.match(ci, /npm run check:examples/);
  assert.match(ci, /tools\/smoke-tarball\.ts/);
  assert.match(ci, /vsce@[\d.]+ package/);
  assert.match(ci, /macos-latest/);
  assert.match(ci, /windows-latest/);
  assert.match(ci, /needs:\s*\[static,\s*demo,\s*docs,\s*packaging,\s*smoke-os,\s*tests\]/);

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

  const passingAllThroughM5PlusL17ToL20 = parsed.laws
    .filter((law) => law.id === law.target && law.id !== "L16")
    .flatMap((law) => law.evidence.map((level, i) => `✔ ${law.id} [${level}]: check ${i} (1.0ms)`))
    .join("\n");

  const atM5 = suite(lawsText, passingAllThroughM5PlusL17ToL20);
  assert.equal(atM5.ok, true, atM5.report);

  const atM6 = suite(lawsText, passingAllThroughM5PlusL17ToL20, { at: "M6" });
  assert.equal(atM6.ok, false);
  assert.deepEqual(
    atM6.verdicts.filter((v) => v.dueNow && !v.checked).map((v) => v.id),
    ["L16"],
  );
});
