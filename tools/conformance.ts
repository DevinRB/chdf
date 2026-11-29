// The conformance matrix (spec §14, law L9): the engine tests, the dogfood
// tests and the type table, on each server, under each settings profile. One
// cell is one run of those test files with the profile as the session's settings.
//
//   node tools/conformance.ts run --server baseline --out cells/
//       one cell, on the engine the environment names (dogfood/engine.ts):
//       CHDF_ENGINE_URL and CHDF_ENGINE_PROFILE. Exits 1 if a test fails.
//   node tools/conformance.ts merge cells/ --out test/support.json
//       the cells that ran, as the data the README's support table is made from
//   node tools/conformance.ts readme
//       rewrites the support table in README.md from test/support.json
//
// The nightly workflow runs the first two and uploads the result. It does not
// push: test/support.json changes in a pull request like anything else, and
// test/conformance.test.ts fails when the README and the file disagree.

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Engine, parseProfile, profileName, targetOf } from "../dogfood/engine.ts";
import { parseRun } from "./laws.ts";

/** The servers of §14. `tag` is the image tag: the baseline LTS by its number, the newest release by the tag that follows it. */
export const SERVERS = [
  { id: "embedded", title: "Embedded (chdb)", image: "" },
  { id: "baseline", title: "26.8 LTS (baseline)", image: "clickhouse/clickhouse-server:26.8" },
  { id: "newest", title: "Newest release", image: "clickhouse/clickhouse-server:latest" },
] as const;
export type ServerId = (typeof SERVERS)[number]["id"];

/**
 * The profiles of §14 that a test names (test/engine.test.ts pins each of these settings), and the
 * server's defaults as the control. The rest of §14 waits for tests that name them: `readonly` (transport),
 * `enable_nullable_tuple_type` and the overflow modes. The join algorithms and the default strictness are not profiles: the
 * engine test of joins runs every value of each beside both values of `join_use_nulls` (decision 0050).
 */
export const PROFILES = [
  "default",
  "aggregate_functions_null_for_empty=0",
  "aggregate_functions_null_for_empty=1",
  "prefer_column_name_to_alias=0",
  "prefer_column_name_to_alias=1",
  "sql_compatible_division_for_integers=0",
  "sql_compatible_division_for_integers=1",
  // What the right side of a join is where no row met it: one lowering for both (S8, decision 0050).
  "join_use_nulls=0",
  "join_use_nulls=1",
  // The old analyzer, which 26.8 still has: where it differs, the compiled SQL must not (decision 0039, point 10). A server
  // that accepts the setting and ignores it, as 26.9 and later do, runs this cell as it runs the default one.
  "enable_analyzer=0",
  // Every expression compiled at first sight. A server compiles an expression once it has met it three times
  // (`compile_expressions`), and experiment E18's compiled.ts is what that changed: a statement right three times failed from the
  // fourth. A test asks each statement once, so this profile is what a server that keeps running does.
  "min_count_to_compile_expression=0",
  // Everything compiled at first sight: aggregate functions are compiled on their own threshold (`compile_aggregate_expressions`,
  // `min_count_to_compile_aggregate_expression`), which the profile above leaves at 3 (decision 0041, experiment E19). A second
  // profile and not a new name for the first, so that the cells a nightly run recorded under that name keep it.
  "min_count_to_compile_expression=0,min_count_to_compile_aggregate_expression=0",
] as const;

/** What a cell runs: the engine tests, and the differential test of the compiler against the reference interpreter. */
export const FILES = ["test/engine.test.ts", "test/dogfood.test.ts", "test/types.test.ts", "test/fixtures.test.ts", "test/reference.test.ts", "test/reductions.test.ts"] as const;

/** `absent`: the server has no such setting, so the profile does not exist there (§14: "where they exist"). */
export type Status = "pass" | "fail" | "absent";

export interface Cell {
  readonly server: ServerId;
  /** What the server said it is: `SELECT version()`. */
  readonly version: string;
  readonly profile: string;
  readonly status: Status;
  readonly passed: number;
  readonly failed: number;
  /** The names of the tests that failed. */
  readonly failing: readonly string[];
  /** Where it ran: `nightly` in the workflow, `local` on someone's machine, `commit` for what the gates run on every commit. */
  readonly ran: "nightly" | "local" | "commit";
  /** The day it ran, UTC. */
  readonly date: string;
  /** The workflow run, when there was one. */
  readonly run: string | null;
}

export interface Support {
  readonly servers: readonly {
    readonly id: ServerId;
    /** Every version the cells of this server reported. More than one means the tag moved during the run. */
    readonly versions: readonly string[];
    readonly ran: Cell["ran"];
    readonly date: string;
    readonly run: string | null;
    /** By profile. What runs on every commit carries no counts: they would move with every test added. */
    readonly cells: Readonly<Record<string, Pick<Cell, "status" | "failing"> & Partial<Pick<Cell, "passed" | "failed">>>>;
  }[];
}

const root = new URL("../", import.meta.url);
export const SUPPORT = new URL("test/support.json", root);
export const README = new URL("README.md", root);

const titleOf = (id: ServerId): string => SERVERS.find((server) => server.id === id)!.title;

/** How a cell is named wherever it is reported: the server, the version it said it is, and the profile. */
export const cellName = (cell: Pick<Cell, "server" | "version" | "profile">): string => `ClickHouse ${cell.version} (${titleOf(cell.server)}) / profile ${cell.profile}`;

/** Runs one cell on the engine `env` names. `output` is what the tests printed. */
export function runCell(server: ServerId, env: Readonly<Record<string, string | undefined>> = process.env): { cell: Cell; output: string } {
  const target = targetOf(env);
  const profile = profileName(target.profile);
  // Asked without the profile: a server that lacks the setting refuses every statement that carries it.
  const probe = new Engine({ ...target, profile: {}, reset: false });
  const version = probe.version();
  const known = new Set(probe.query("SELECT name FROM system.settings").map((row) => row["name"]));
  const missing = Object.keys(target.profile).filter((name) => !known.has(name));
  const base = { server, version, profile, ran: env["GITHUB_ACTIONS"] ? "nightly" : "local", date: new Date().toISOString().slice(0, 10), run: env["GITHUB_RUN_ID"] ? `${env["GITHUB_SERVER_URL"]}/${env["GITHUB_REPOSITORY"]}/actions/runs/${env["GITHUB_RUN_ID"]}` : null } as const;
  if (missing.length) return { cell: { ...base, status: "absent", passed: 0, failed: 0, failing: [] }, output: `ClickHouse ${version} has no setting ${missing.join(", ")}: the profile does not exist on this server.\n` };
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...FILES], { cwd: root, env: { ...env }, encoding: "utf8", maxBuffer: 1 << 28 });
  const output = `${result.stdout}${result.stderr}`;
  const ran = [...parseRun(output)];
  const failing = ran.filter(([, ok]) => !ok).map(([name]) => name);
  const passed = ran.length - failing.length;
  // No test that ran is not a pass, and neither is a runner that died after the last one.
  const ok = result.status === 0 && failing.length === 0 && passed > 0;
  return { cell: { ...base, status: ok ? "pass" : "fail", passed, failed: failing.length, failing: ok || failing.length ? failing : ["the test run itself failed"] }, output };
}

/**
 * The cells that ran, by server. A server with no cell keeps what `before` says of it. The embedded
 * engine is not taken from cells: what is claimed of it is what the gates run on every commit, which
 * is the server's defaults on the version given.
 */
export function merge(cells: readonly Cell[], embedded: string, before: Support = { servers: [] }): Support {
  const servers = SERVERS.flatMap((server): Support["servers"] => {
    if (server.id === "embedded") return [{ id: server.id, versions: [embedded], ran: "commit", date: "", run: null, cells: { default: { status: "pass", failing: [] } } }];
    const mine = cells.filter((cell) => cell.server === server.id);
    const kept = before.servers.find((s) => s.id === server.id);
    if (!mine.length) return kept ? [kept] : [];
    const last = mine.reduce((a, b) => (b.date > a.date ? b : a));
    return [
      {
        id: server.id,
        versions: [...new Set(mine.map((cell) => cell.version))].sort(),
        ran: last.ran,
        date: last.date,
        run: last.run,
        cells: Object.fromEntries(PROFILES.flatMap((profile) => mine.filter((cell) => cell.profile === profile).map((cell) => [profile, { status: cell.status, passed: cell.passed, failed: cell.failed, failing: cell.failing }]))),
      },
    ];
  });
  return { servers };
}

const RAN = { commit: "on every commit, by `npm run gates`", nightly: "by the nightly workflow", local: "by hand on a local container, not yet by the nightly workflow" } as const;

/** The support table: one row per profile, one column per server, and under it where each column came from and what fails. */
export function table(support: Support): string {
  const by = new Map(support.servers.map((server) => [server.id, server]));
  const head = SERVERS.map((server) => `${server.title}${by.has(server.id) ? `<br>${by.get(server.id)!.versions.join(", ")}` : ""}`);
  const mark = (id: ServerId, profile: string): string => {
    const cell = by.get(id)?.cells[profile];
    if (!cell) return "not run";
    if (cell.status === "absent") return "no such setting";
    return cell.status === "pass" ? "pass" : `**fail** (${cell.failed ?? "?"} of ${(cell.passed ?? 0) + (cell.failed ?? 0)})`;
  };
  const lines = [`| Settings profile | ${head.join(" | ")} |`, `| :-- | ${SERVERS.map(() => ":--").join(" | ")} |`, ...PROFILES.map((profile) => `| ${profile === "default" ? "server defaults" : `\`${profile}\``} | ${SERVERS.map((server) => mark(server.id, profile)).join(" | ")} |`), ""];
  for (const server of SERVERS) {
    const found = by.get(server.id);
    if (!found) {
      lines.push(`- **${server.title}**: not run yet.`);
      continue;
    }
    const failing = [...new Set(Object.values(found.cells).flatMap((cell) => cell.failing))];
    const where = found.run ? `[${RAN[found.ran]}](${found.run})` : RAN[found.ran];
    const when = found.ran === "commit" ? "" : ` on ${found.date}`;
    lines.push(`- **${server.title}**: run${when} ${where}.${failing.length ? ` Failing: ${failing.map((name) => `“${name}”`).join("; ")}.` : ""}`);
  }
  return lines.join("\n");
}

const BEGIN = "<!-- support: generated from test/support.json by `npm run support`. Do not edit by hand. -->";
const END = "<!-- /support -->";

/** The README with its support table replaced. Undefined when the README has no place for one. */
export function withTable(readme: string, support: Support): string | undefined {
  const from = readme.indexOf(BEGIN);
  const to = readme.indexOf(END);
  if (from < 0 || to < from) return undefined;
  return `${readme.slice(0, from)}${BEGIN}\n${table(support)}\n${readme.slice(to)}`;
}

export const readSupport = (): Support => JSON.parse(readFileSync(SUPPORT, "utf8")) as Support;

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const option = (name: string): string | undefined => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const summary = (text: string): void => {
    if (process.env["GITHUB_STEP_SUMMARY"]) appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${text}\n`);
  };
  if (command === "run") {
    const server = option("--server") as ServerId | undefined;
    if (!server || !SERVERS.some((s) => s.id === server)) throw new Error(`--server takes one of ${SERVERS.map((s) => s.id).join(", ")}`);
    if ((server === "embedded") !== !process.env["CHDF_ENGINE_URL"]) throw new Error(server === "embedded" ? "The embedded engine is run with CHDF_ENGINE_URL unset." : `--server ${server} needs CHDF_ENGINE_URL: the cell would otherwise run on the embedded engine and be recorded as a server.`);
    parseProfile(process.env["CHDF_ENGINE_PROFILE"]);
    const { cell, output } = runCell(server);
    const name = cellName(cell);
    console.log(output.trimEnd());
    const verdict = cell.status === "absent" ? "no such setting on this server, nothing run" : `${cell.passed} passed, ${cell.failed} failed`;
    console.log(`\n${cell.status === "fail" ? "FAIL" : "ok  "} ${name}: ${verdict}`);
    for (const test of cell.failing) {
      console.log(`FAIL ${name}: ${test}`);
      if (process.env["GITHUB_ACTIONS"]) console.log(`::error title=${name}::${test}`);
    }
    summary(`### ${cell.status === "fail" ? "FAIL" : "ok"}: ${name}\n\n${verdict}\n${cell.failing.map((test) => `- ${test}`).join("\n")}`);
    const out = option("--out");
    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(`${out}/${cell.server}-${cell.profile.replace(/[^a-z0-9_]+/g, "-")}.json`, `${JSON.stringify(cell, null, 2)}\n`);
    }
    process.exit(cell.status === "fail" ? 1 : 0);
  } else if (command === "merge") {
    const dir = rest[0];
    if (!dir || dir.startsWith("--")) throw new Error("merge takes the directory the cells were written to");
    const cells = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json")).sort().map((name) => JSON.parse(readFileSync(`${dir}/${name}`, "utf8")) as Cell);
    const support = merge(cells, new Engine({ profile: {}, reset: false }).version(), rest.includes("--fresh") ? { servers: [] } : readSupport());
    const out = option("--out");
    if (out) writeFileSync(out, `${JSON.stringify(support, null, 2)}\n`);
    console.log(table(support));
    summary(`## The matrix that ran\n\n${table(support)}\n\nTo publish it: put the \`support\` artifact at \`test/support.json\`, run \`npm run support\`, and open a pull request.`);
  } else if (command === "readme") {
    const next = withTable(readFileSync(README, "utf8"), readSupport());
    if (next === undefined) throw new Error("README.md has no support table markers.");
    writeFileSync(README, next);
    console.log("README.md: the support table is test/support.json.");
  } else {
    throw new Error("usage: node tools/conformance.ts run --server <id> [--out dir] | merge <dir> [--out file] [--fresh] | readme");
  }
}
