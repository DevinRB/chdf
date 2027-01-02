// Every gate, one command. CI runs the same gates in parallel jobs, so green here is green there.
//
//   npm run gates                  Phase 1 (static/budgets) then Phase 2 (tests + laws), uncontended
//   npm run gates -- tests         only the named ones
//   npm run gates -- --timings     include the slowest 5 tests diagnostic note
//   npm run gates -- --verbose     print full raw test output when tests fail
//   npm run golden                 rewrite dogfood/golden/ after an intended change

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { buildDist } from "./build.ts";
import { sizeGate, typeCostGate } from "./budgets.ts";
import { readLaws, readPinned, suite } from "./laws.ts";
import { specLock } from "./speclock.ts";

interface Result {
  readonly ok: boolean;
  /** One line for the summary. */
  readonly note: string;
  /** Shown only when the gate fails. */
  readonly output: string;
  /** Shown when the gate passes: what it found, for a gate whose finding is more than a line. */
  readonly report?: string;
}

interface CommandRun {
  readonly code: number;
  readonly output: string;
}

interface TestSuiteRun extends CommandRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly seconds: number;
}

interface TestTiming {
  readonly name: string;
  readonly ms: number;
}

interface GateRun {
  readonly name: string;
  readonly result: Result;
  readonly seconds: number;
}

const node = process.execPath;
const current = "node_modules/typescript/bin/tsc";
const floor = "node_modules/ts-floor/bin/tsc";

const PROGRESS_INTERVAL_MS = 15_000;
const SLOW_SUITE_THRESHOLD_S = 60;
const PHASE2_GATES = new Set(["tests", "laws"]);

/** Heaviest test files scheduled first (LPT) so long-running suites do not create a tail. */
const HEAVY_TESTS: readonly string[] = [
  "test/reference.test.ts",
  "test/reference-m2.test.ts",
  "test/reference-mutants.test.ts",
  "test/engine.test.ts",
  "test/load.test.ts",
  "test/data.test.ts",
  "test/pack.test.ts",
  "test/builders.test.ts",
  "test/guide.test.ts",
  "test/bind.test.ts",
  "test/arrow.test.ts",
  "test/catalog.test.ts",
  "test/chdb-sources.test.ts",
  "test/lake.test.ts",
  "test/sealed.test.ts",
  "test/source.test.ts",
  "test/cli.test.ts",
  "test/mcp.test.ts",
  "test/geo-core.test.ts",
  "test/geo-subpath.test.ts",
];

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

const shardArg = process.argv.find((arg) => arg.startsWith("--shard="));
const shardSpec = (() => {
  if (!shardArg) return undefined;
  const raw = shardArg.slice("--shard=".length);
  const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw);
  const index = m ? Number(m[1]) : 0;
  const total = m ? Number(m[2]) : 0;
  if (!m || index > total) {
    throw new Error(`Invalid --shard=${raw}. Expected --shard=K/N with 1 <= K <= N.`);
  }
  return { index, total };
})();

function discoverTestFiles(): string[] {
  const all = readdirSync("test")
    .filter((name) => name.endsWith(".test.ts"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => `test/${name}`);
  const existing = new Set(all);
  const prioritized = HEAVY_TESTS.filter((file) => existing.has(file));
  const prioritizedSet = new Set(prioritized);
  const rest = all.filter((file) => !prioritizedSet.has(file));
  const ordered = [...prioritized, ...rest];
  return shardSpec ? ordered.filter((_, i) => i % shardSpec.total === shardSpec.index - 1) : ordered;
}

function testConcurrency(): string {
  const configured = process.env["CHDF_TEST_CONCURRENCY"]?.trim();
  if (configured) return configured;
  return String(Math.max(2, availableParallelism()));
}

function run(args: readonly string[], env: Record<string, string> = {}): Promise<CommandRun> {
  return new Promise((resolve) => {
    const child = spawn(node, args, { env: { ...process.env, ...env } });
    let output = "";
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve({ code, output });
    };
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => {
      output += `${String(error)}\n`;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

function runTestsStreaming(): Promise<TestSuiteRun> {
  const files = discoverTestFiles();
  const args = ["--test", `--test-concurrency=${testConcurrency()}`, "--test-reporter=spec", ...files];
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const child = spawn(node, args, { env: process.env });
    let output = "";
    let stdout = "";
    let stderr = "";
    let pendingLine = "";
    let passed = 0;
    let failed = 0;
    let inFailureSummary = false;
    let settled = false;

    const elapsed = (): string => `${Math.round((performance.now() - startedAt) / 1000)}s`;

    const handleLine = (rawLine: string): void => {
      const clean = stripAnsi(rawLine);
      if (/^✖ failing tests:\s*$/.test(clean.trim())) {
        inFailureSummary = true;
        return;
      }
      if (inFailureSummary) return;
      const m = /^\s*(✔|✖) (.+) \(\d+(?:\.\d+)?ms\)(.*)$/.exec(clean);
      if (!m || /#\s*(SKIP|TODO)/i.test(m[3]!)) return;
      if (m[1] === "✔") {
        passed++;
      } else {
        failed++;
        process.stderr.write(`  [tests ${elapsed()}] ${clean.trim()}\n`);
      }
    };

    const timer = setInterval(() => {
      process.stderr.write(`  [tests ${elapsed()}] ${passed} passed, ${failed} failed (running...)\n`);
    }, PROGRESS_INTERVAL_MS);
    timer.unref();

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (pendingLine) {
        handleLine(pendingLine);
        pendingLine = "";
      }
      resolve({ code, output, stdout, stderr, seconds: (performance.now() - startedAt) / 1000 });
    };

    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      stdout += text;
      output += text;
      const parts = (pendingLine + text).split("\n");
      pendingLine = parts.pop() ?? "";
      for (const line of parts) handleLine(line);
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderr += text;
      output += text;
    });
    child.on("error", (error) => {
      const text = `${String(error)}\n`;
      stderr += text;
      output += text;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

function parseTestTimings(stdout: string): TestTiming[] {
  const timings: TestTiming[] = [];
  for (const line of stripAnsi(stdout).split("\n")) {
    if (/^✖ failing tests:\s*$/.test(line.trim())) break;
    const m = /^\s*(✔|✖) (.+) \((\d+(?:\.\d+)?)ms\)(.*)$/.exec(line);
    if (!m || /#\s*(SKIP|TODO)/i.test(m[4]!)) continue;
    timings.push({ name: m[2]!, ms: Number(m[3]!) });
  }
  return timings.sort((a, b) => b.ms - a.ms);
}

function formatSlowestTests(stdout: string, limit = 5): string {
  const top = parseTestTimings(stdout).slice(0, limit);
  if (!top.length) return "";
  const fmt = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`);
  return [`slowest ${top.length} tests:`, ...top.map((t, i) => `  ${i + 1}. ${fmt(t.ms).padStart(7)}  ${t.name}`)].join("\n");
}

function extractFailureOutput(stdout: string, stderr: string, rawOutput: string): string {
  const lines = stripAnsi(stdout).split("\n");
  const summary = lines.filter((line) => /^ℹ (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) /.test(line));
  const failingIdx = lines.findIndex((line) => /^✖ failing tests:\s*$/.test(line.trim()));
  const blocks: string[] = [];

  if (failingIdx !== -1) {
    blocks.push(lines.slice(failingIdx).join("\n").trimEnd());
  } else {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)✖ /.exec(lines[i]!);
      if (!m) continue;
      const baseIndent = m[1]!.length;
      const chunk: string[] = [lines[i]!];
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.trim() === "") {
          chunk.push(next);
          i++;
          continue;
        }
        const nextIndent = /^(\s*)/.exec(next)?.[1]?.length ?? 0;
        if (nextIndent > baseIndent) {
          chunk.push(next);
          i++;
          continue;
        }
        break;
      }
      while (chunk.length > 1 && chunk.at(-1)?.trim() === "") chunk.pop();
      blocks.push(chunk.join("\n"));
    }
  }

  const sections: string[] = [];
  if (blocks.length) sections.push(blocks.join("\n\n"));
  if (summary.length) sections.push(summary.join("\n"));
  const stderrTrim = stripAnsi(stderr).trim();
  if (stderrTrim) sections.push(`stderr:\n${stderrTrim}`);
  if (!sections.length) return rawOutput.trim();
  sections.push("(re-run with --verbose for full test log)");
  return sections.join("\n\n");
}

const command = async (args: readonly string[], note: (output: string) => string = () => ""): Promise<Result> => {
  const { code, output } = await run(args);
  return { ok: code === 0, note: code === 0 ? note(output) : "", output };
};

const lastLine = (output: string): string => output.trim().split("\n").at(-1) ?? "";

const showTimings = process.argv.includes("--timings");
const verbose = process.argv.includes("--verbose");

/** One test run, shared by the gates that read it. */
let tests: Promise<TestSuiteRun> | undefined;
const testRun = (): Promise<TestSuiteRun> => (tests ??= runTestsStreaming());

const gates: Record<string, () => Promise<Result>> = {
  // The spec and the laws change only together with a decision record.
  // Untracked files count too (tools/speclock.ts).
  "spec lock": () => specLock(process.env["GITHUB_BASE_REF"] ? `origin/${process.env["GITHUB_BASE_REF"]}` : "origin/main"),

  // The entry points that are built: no dependencies, and the sizes BUDGETS.md states.
  size: sizeGate,

  // The project itself, on the current compiler.
  typecheck: () => command([current, "-p", "tsconfig.json", "--pretty", "false"]),

  // The public types, on the newest and the oldest compiler a user may have.
  "contracts (current)": () => command([current, "-p", "spec", "--pretty", "false"]),
  "contracts (floor)": () => command([floor, "-p", "spec", "--pretty", "false"], () => "TypeScript 5.0"),

  // Every rejection in the type tests fails on its own line, for the pinned reason.
  rejections: () => command(["tools/audit-expect.ts", current], lastLine),

  // Spec, contracts, tests and laws name the same things.
  xref: () => command(["tools/xref.ts"], lastLine),

  // What the contracts cost a compiler on a wide catalog, against BUDGETS.md.
  "type cost": typeCostGate,

  // Unit, golden, engine and dogfood tests. The engine is an embedded ClickHouse.
  tests: async () => {
    const { code, output, stdout, stderr, seconds } = await testRun();
    const clean = stripAnsi(output);
    const count = (name: string): string => new RegExp(`^ℹ ${name} (\\d+)`, "m").exec(clean)?.[1] ?? "?";
    const pass = count("pass");
    const fail = count("fail");
    const note = pass !== "?" || fail !== "?" ? `${pass} passed, ${fail} failed` : "";
    const slowest = showTimings || seconds > SLOW_SUITE_THRESHOLD_S ? formatSlowestTests(stdout) : "";
    if (code === 0) {
      return { ok: true, note, output, ...(slowest ? { report: slowest } : {}) };
    }
    const baseFailure = verbose ? output : extractFailureOutput(stdout, stderr, output);
    const failOutput = slowest ? `${baseFailure}\n\n${slowest}` : baseFailure;
    return { ok: false, note, output: failOutput };
  },

  // Every row of LAWS.md due at or before the milestone it records as closed has a check that ran in that
  // same test run, at its recorded evidence, and no row that was checked has lost its check.
  laws: async () => {
    const { ok, note, report } = suite(readLaws(), (await testRun()).output, { pinned: readPinned() });
    return { ok, note, output: report, report };
  },
};

if (process.argv.includes("--golden")) {
  const pins = await run(["tools/audit-expect.ts", current, "--update"]);
  const golden = await run(["--test", "--test-reporter=dot", "test/dogfood.test.ts"], { UPDATE_GOLDEN: "1" });
  const refDogfood = await run(["--test", "--test-reporter=dot", "--test-name-pattern=dogfood queries without server-only", "test/reference.test.ts"]);
  const code = pins.code || golden.code || refDogfood.code;
  console.log(code === 0 ? "dogfood/golden/ and spec/rejections.txt rewritten. Read the diff before you commit it." : pins.output + golden.output + refDogfood.output);
  process.exit(code);
}

const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const unknown = wanted.filter((name) => !(name in gates));
if (unknown.length) throw new Error(`No gate named ${unknown.join(", ")}. Gates: ${Object.keys(gates).join(", ")}`);
const names = wanted.length ? wanted : Object.keys(gates);
if (shardSpec && names.includes("laws")) {
  throw new Error("laws gate requires an unsharded test run (do not combine `laws` with --shard=).");
}

const started = performance.now();
if (names.some((n) => n === "tests" || n === "laws" || n === "typecheck")) {
  await buildDist();
}

const width = Math.max(...names.map((name) => name.length));
const maxParallel = Math.max(2, availableParallelism());
const runPhase = async (phase: readonly string[]): Promise<GateRun[]> => {
  const queue = [...phase];
  const out: GateRun[] = [];
  const worker = async (): Promise<void> => {
    for (;;) {
      const name = queue.shift();
      if (!name) return;
      const at = performance.now();
      const result = await gates[name]!().catch((error: unknown): Result => ({ ok: false, note: "", output: String(error) }));
      const entry: GateRun = { name, result, seconds: (performance.now() - at) / 1000 };
      console.log(`${entry.result.ok ? "ok  " : "FAIL"} ${entry.name.padEnd(width)} ${entry.seconds.toFixed(1).padStart(5)}s  ${entry.result.note}`);
      out.push(entry);
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxParallel, phase.length) }, () => worker()));
  return out;
};

const phase1 = names.filter((name) => !PHASE2_GATES.has(name));
const phase2 = names.filter((name) => PHASE2_GATES.has(name));

const results: GateRun[] = [];
if (phase1.length) results.push(...(await runPhase(phase1)));
if (phase2.length) results.push(...(await runPhase(phase2)));

const byName = new Map(results.map((entry) => [entry.name, entry]));
const ordered = names.map((name) => byName.get(name)!);

for (const { name, result } of ordered) if (result.ok && result.report) console.log(`\n---- ${name} ----\n${result.report.trim()}`);
const failed = ordered.filter(({ result }) => !result.ok);
for (const { name, result } of failed) console.log(`\n---- ${name} ----\n${result.output.trim()}`);
console.log(`\n${failed.length ? `${failed.length} of ${results.length} gates failed` : `${results.length} gates passed`} in ${((performance.now() - started) / 1000).toFixed(1)}s`);
process.exit(failed.length ? 1 : 0);
