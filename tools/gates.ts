// Every gate, one command. CI runs exactly this, so green here is green there.
//
//   npm run gates             all of them, in parallel
//   npm run gates -- tests    only the named ones
//   npm run golden            rewrite dogfood/golden/ after an intended change

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

interface Result {
  readonly ok: boolean;
  /** One line for the summary. */
  readonly note: string;
  /** Shown only when the gate fails. */
  readonly output: string;
}

const node = process.execPath;
const current = "node_modules/typescript/bin/tsc";
const floor = "node_modules/ts-floor/bin/tsc";

function run(args: readonly string[], env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(node, args, { env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

const command = async (args: readonly string[], note: (output: string) => string = () => ""): Promise<Result> => {
  const { code, output } = await run(args);
  return { ok: code === 0, note: code === 0 ? note(output) : "", output };
};

const lastLine = (output: string): string => output.trim().split("\n").at(-1) ?? "";
const git = (...args: string[]): Promise<{ code: number; output: string }> =>
  new Promise((resolve) => {
    const child = spawn("git", args);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("error", () => resolve({ code: 1, output: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });

/** Gzip budget for the core entry point, in bytes (spec §3.2). */
const CORE_BUDGET = 30_000;
/** What only a decision record may change (AGENTS.md). */
const PROTECTED = ["spec/spec.md", "spec/contracts.ts", "LAWS.md"];

const gates: Record<string, () => Promise<Result>> = {
  // The project itself, on the current compiler.
  typecheck: () => command([current, "-p", "tsconfig.json", "--pretty", "false"]),

  // The public types, on the oldest and the newest compiler a user may have.
  "contracts (floor)": () => command([floor, "-p", "spec", "--pretty", "false"], () => "TypeScript 5.0"),
  "contracts (current)": () => command([current, "-p", "spec", "--pretty", "false"]),

  // Every rejection in the type tests fails on its own line, for the pinned reason.
  rejections: () => command(["tools/audit-expect.ts", current], lastLine),

  // Spec, contracts, tests and laws name the same things.
  xref: () => command(["tools/xref.ts"], lastLine),

  // Unit, golden, engine and dogfood tests. The engine is an embedded ClickHouse.
  tests: () =>
    command(["--test", "--test-reporter=spec", "test/*.test.ts"], (output) => {
      const count = (name: string): string => new RegExp(`^ℹ ${name} (\\d+)`, "m").exec(output)?.[1] ?? "?";
      return `${count("pass")} passed, ${count("fail")} failed`;
    }),

  // The core entry point: no dependencies, and inside its size budget.
  size: async () => {
    const dependencies = Object.keys((JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: object }).dependencies ?? {});
    if (dependencies.length) return { ok: false, note: "", output: `chdf has no run-time dependencies (spec §3.2). Found: ${dependencies.join(", ")}` };
    const bundle = await build({ entryPoints: ["src/index.ts"], bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
    const bytes = gzipSync(bundle.outputFiles[0]!.contents).length;
    const note = `core is ${(bytes / 1000).toFixed(1)} kB gzip of ${CORE_BUDGET / 1000}`;
    return { ok: bytes <= CORE_BUDGET, note, output: `${note}: over budget.` };
  },

  // The spec and the laws change only together with a decision record.
  "spec lock": async () => {
    const base = process.env["GITHUB_BASE_REF"] ? `origin/${process.env["GITHUB_BASE_REF"]}` : "origin/main";
    const merge = await git("merge-base", base, "HEAD");
    if (merge.code !== 0) return { ok: true, note: `no ${base} to compare with`, output: "" };
    const changed = (await git("diff", "--name-only", merge.output.trim())).output.split("\n").filter(Boolean);
    const touched = changed.filter((path) => PROTECTED.includes(path));
    const decided = changed.some((path) => /^decisions\/\d{4}-.+\.md$/.test(path));
    if (touched.length && !decided) {
      return { ok: false, note: "", output: `${touched.join(", ")} changed with no decision record. Add decisions/NNNN-title.md in the same pull request (AGENTS.md).` };
    }
    return { ok: true, note: touched.length ? `${touched.length} protected file(s), with a decision` : "", output: "" };
  },
};

if (process.argv.includes("--golden")) {
  const pins = await run(["tools/audit-expect.ts", current, "--update"]);
  const golden = await run(["--test", "--test-reporter=dot", "test/dogfood.test.ts"], { UPDATE_GOLDEN: "1" });
  const code = pins.code || golden.code;
  console.log(code === 0 ? "dogfood/golden/ and spec/rejections.txt rewritten. Read the diff before you commit it." : pins.output + golden.output);
  process.exit(code);
}

const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const unknown = wanted.filter((name) => !(name in gates));
if (unknown.length) throw new Error(`No gate named ${unknown.join(", ")}. Gates: ${Object.keys(gates).join(", ")}`);
const names = wanted.length ? wanted : Object.keys(gates);

const started = performance.now();
const results = await Promise.all(
  names.map(async (name) => {
    const at = performance.now();
    const result = await gates[name]!().catch((error: unknown): Result => ({ ok: false, note: "", output: String(error) }));
    return { name, result, seconds: (performance.now() - at) / 1000 };
  }),
);

const width = Math.max(...names.map((name) => name.length));
for (const { name, result, seconds } of results) {
  console.log(`${result.ok ? "ok  " : "FAIL"} ${name.padEnd(width)} ${seconds.toFixed(1).padStart(5)}s  ${result.note}`);
}
const failed = results.filter(({ result }) => !result.ok);
for (const { name, result } of failed) console.log(`\n---- ${name} ----\n${result.output.trim()}`);
console.log(`\n${failed.length ? `${failed.length} of ${results.length} gates failed` : `${results.length} gates passed`} in ${((performance.now() - started) / 1000).toFixed(1)}s`);
process.exit(failed.length ? 1 : 0);
