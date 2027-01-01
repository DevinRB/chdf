// Conformance matrix runner (spec §14, law L9): runs the engine, dogfood,
// type-table, fixture, reduction, differential, and domain pack tests across
// each server and settings profile.
//
//   node tools/conformance.ts run --server baseline --out cells/
//       run one matrix cell using CHDF_ENGINE_URL and CHDF_ENGINE_PROFILE; exits 1 on failure
//   node tools/conformance.ts merge cells/ --out test/support.json
//       merge recorded cell JSON files into test/support.json
//   node tools/conformance.ts readme
//       regenerate the support table in README.md from test/support.json
//
// The nightly workflow runs `run` and `merge` and uploads the artifact.
// test/conformance.test.ts verifies that README.md matches test/support.json.

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Engine, parseProfile, profileName, targetOf } from "../dogfood/engine.ts";
import { parseRun } from "./laws.ts";

/** Target servers from spec §14 (embedded chdb, baseline LTS, and newest release). */
export const SERVERS = [
  { id: "embedded", title: "Embedded (chdb)", image: "" },
  { id: "baseline", title: "26.8 LTS (baseline)", image: "mirror.gcr.io/clickhouse/clickhouse-server:26.8" },
  { id: "newest", title: "Newest release", image: "mirror.gcr.io/clickhouse/clickhouse-server:latest" },
] as const;
export type ServerId = (typeof SERVERS)[number]["id"];

/**
 * Settings profiles from spec §14 covered by engine tests, plus server defaults.
 * Join algorithms and default strictness are tested inside test/engine.test.ts
 * alongside both values of `join_use_nulls` (decision 0050).
 */
export const PROFILES = [
  "default",
  "aggregate_functions_null_for_empty=0",
  "aggregate_functions_null_for_empty=1",
  "prefer_column_name_to_alias=0",
  "prefer_column_name_to_alias=1",
  "sql_compatible_division_for_integers=0",
  "sql_compatible_division_for_integers=1",
  // Right-side unmatched join values: one lowering must handle both settings (S8, decision 0050).
  "join_use_nulls=0",
  "join_use_nulls=1",
  // Force JIT compilation on first execution (normally triggered after 3 runs; see E18).
  "min_count_to_compile_expression=0",
  // Also JIT-compile aggregate functions on first execution (decision 0041, E19).
  "min_count_to_compile_expression=0,min_count_to_compile_aggregate_expression=0",
  // ClickHouse Cloud compatibility pin (spec §14, #129, decision 0117).
  "compatibility=25.5",
] as const;

/** Test files executed for each matrix cell. */
export const FILES = [
  "test/engine.test.ts",
  "test/dogfood.test.ts",
  "test/types.test.ts",
  "test/fixtures.test.ts",
  "test/reference.test.ts",
  "test/reference-m2.test.ts",
  "test/reference-mutants.test.ts",
  "test/reductions.test.ts",
  "test/qf.test.ts",
  "test/macro.test.ts",
  "test/futures.test.ts",
  "test/otel.test.ts",
  "test/analytics.test.ts",
  "test/genai.test.ts",
  "test/ops.test.ts",
  "test/geo-core.test.ts",
  "test/geo-subpath.test.ts",
] as const;

/** `absent` means the server does not support one or more settings in the profile (spec §14). */
export type Status = "pass" | "fail" | "absent";

export interface Cell {
  readonly server: ServerId;
  /** Server version returned by `SELECT version()`. */
  readonly version: string;
  readonly profile: string;
  readonly status: Status;
  readonly passed: number;
  readonly failed: number;
  /** Names of failing tests. */
  readonly failing: readonly string[];
  /** Execution origin: `nightly` (CI workflow), `local` (container), or `commit` (gates). */
  readonly ran: "nightly" | "local" | "commit";
  /** UTC run date (YYYY-MM-DD). */
  readonly date: string;
  /** Workflow run URL, if run in GitHub Actions. */
  readonly run: string | null;
}

export interface Support {
  readonly servers: readonly {
    readonly id: ServerId;
    /** Distinct server versions observed across cells (multiple indicates the tag moved mid-run). */
    readonly versions: readonly string[];
    readonly ran: Cell["ran"];
    readonly date: string;
    readonly run: string | null;
    /** Results keyed by profile. Commit-gate entries omit counts so adding tests does not churn support.json. */
    readonly cells: Readonly<Record<string, Pick<Cell, "status" | "failing"> & Partial<Pick<Cell, "passed" | "failed">>>>;
  }[];
}

const root = new URL("../", import.meta.url);
export const SUPPORT = new URL("test/support.json", root);
export const README = new URL("README.md", root);

const titleOf = (id: ServerId): string => SERVERS.find((server) => server.id === id)!.title;

/** Human-readable cell label: server version, server title, and profile. */
export const cellName = (cell: Pick<Cell, "server" | "version" | "profile">): string => `ClickHouse ${cell.version} (${titleOf(cell.server)}) / profile ${cell.profile}`;

/** Runs one matrix cell against the engine configured in `env`. */
export function runCell(server: ServerId, env: Readonly<Record<string, string | undefined>> = process.env): { cell: Cell; output: string } {
  const target = targetOf(env);
  const profile = profileName(target.profile);
  // Probe without the profile first so unsupported settings do not reject the version check.
  const probe = new Engine({ ...target, profile: {}, reset: false });
  const version = probe.version();
  const known = new Set(probe.query("SELECT name FROM system.settings").map((row) => row["name"]));
  const missing = Object.keys(target.profile).filter((name) => !known.has(name));
  const base = { server, version, profile, ran: env["GITHUB_ACTIONS"] ? "nightly" : "local", date: new Date().toISOString().slice(0, 10), run: env["GITHUB_RUN_ID"] ? `${env["GITHUB_SERVER_URL"]}/${env["GITHUB_REPOSITORY"]}/actions/runs/${env["GITHUB_RUN_ID"]}` : null } as const;
  if (missing.length) return { cell: { ...base, status: "absent", passed: 0, failed: 0, failing: [] }, output: `ClickHouse ${version} does not support setting(s): ${missing.join(", ")}. Skipping profile.\n` };
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...FILES], { cwd: root, env: { ...env }, encoding: "utf8", maxBuffer: 1 << 28 });
  const output = `${result.stdout}${result.stderr}`;
  const ran = [...parseRun(output)];
  const failing = ran.filter(([, ok]) => !ok).map(([name]) => name);
  const passed = ran.length - failing.length;
  // Require exit 0, zero failing tests, and at least one passing test.
  const ok = result.status === 0 && failing.length === 0 && passed > 0;
  return { cell: { ...base, status: ok ? "pass" : "fail", passed, failed: failing.length, failing: ok || failing.length ? failing : ["test runner exited with failure"] }, output };
}

/**
 * Merges newly recorded cells into existing support data. Servers absent from
 * `cells` retain their prior entry in `before`. The embedded entry always
 * reflects the commit-gate defaults at the given version.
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

const RAN = { commit: "on every commit, by `npm run gates`", nightly: "by the nightly workflow", local: "manually on a local container (not yet in the nightly workflow)" } as const;

/** Renders the Markdown support table and per-server provenance notes. */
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

/** Replaces the support table between markers in README.md, or returns undefined if markers are missing. */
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
    if (!server || !SERVERS.some((s) => s.id === server)) throw new Error(`--server must be one of: ${SERVERS.map((s) => s.id).join(", ")}`);
    if ((server === "embedded") !== !process.env["CHDF_ENGINE_URL"]) throw new Error(server === "embedded" ? "Unset CHDF_ENGINE_URL when running --server embedded." : `--server ${server} requires CHDF_ENGINE_URL (otherwise tests would run against embedded chdb).`);
    parseProfile(process.env["CHDF_ENGINE_PROFILE"]);
    const { cell, output } = runCell(server);
    const name = cellName(cell);
    console.log(output.trimEnd());
    const verdict = cell.status === "absent" ? "unsupported setting on this server; skipped" : `${cell.passed} passed, ${cell.failed} failed`;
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
    if (!dir || dir.startsWith("--")) throw new Error("merge requires the directory containing cell JSON files");
    const cells = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json")).sort().map((name) => JSON.parse(readFileSync(`${dir}/${name}`, "utf8")) as Cell);
    const support = merge(cells, new Engine({ profile: {}, reset: false }).version(), rest.includes("--fresh") ? { servers: [] } : readSupport());
    const out = option("--out");
    if (out) writeFileSync(out, `${JSON.stringify(support, null, 2)}\n`);
    console.log(table(support));
    summary(`## Conformance matrix results\n\n${table(support)}\n\nTo update README.md: save the \`support\` artifact to \`test/support.json\`, run \`npm run support\`, and open a PR.`);
  } else if (command === "readme") {
    const next = withTable(readFileSync(README, "utf8"), readSupport());
    if (next === undefined) throw new Error("README.md is missing support table markers.");
    writeFileSync(README, next);
    console.log("Updated support table in README.md from test/support.json.");
  } else {
    throw new Error("Usage: node tools/conformance.ts run --server <id> [--out dir] | merge <dir> [--out file] [--fresh] | readme");
  }
}
