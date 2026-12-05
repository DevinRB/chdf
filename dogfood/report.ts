// Dogfood status report: load repository data into embedded ClickHouse,
// run every query in queries.ts through chdf's transport and collect(),
// and render the status report.
//
//   node dogfood/report.ts                print the report using the fixture
//   node dogfood/report.ts --live         fetch live repository data (GITHUB_TOKEN, GITHUB_REPOSITORY)
//   node dogfood/report.ts --live --issue publish the live report to the status issue
//
// Each query sits on one of four rungs and advances automatically as capabilities are built:
//   1 written   type-checks against the contracts, waiting on an unbuilt capability
//   2 compiles  sql() succeeds; SQL is pinned in dogfood/golden/
//   3 answers   compiled SQL runs on ClickHouse; fixture results are pinned
//   4 native    collect() returns typed results over chdf's transport

import { appendFileSync, readFileSync } from "node:fs";
import type { Capabilities, CausalCertificate, Table } from "../spec/contracts.ts";
import { buildConnection } from "../src/connect.ts";
import { ChdfError } from "../src/index.ts";
import { toSource } from "../src/source.ts";
import { said } from "../src/info.ts";
import { parseBudgets } from "../tools/budgets.ts";
import { readLaws, runTests, suite } from "../tools/laws.ts";
import { COMMITTED, committed } from "../tools/pull.ts";
import { coverage, type Coverage } from "./coverage.ts";
import { Engine, type Row } from "./engine.ts";
import { fetchRows, lawRows, memberRows, type Rows } from "./export.ts";
import { fixture, NOW } from "./fixture.ts";
import { db } from "./model.ts";
import { questions, type Question } from "./queries.ts";
import { DATABASE, ddl, dictionaryDdl, type TableName } from "./tables.ts";

export interface Answer {
  readonly id: string;
  readonly asks: string;
  readonly rung: 1 | 2 | 3 | 4;
  /** Rung 1: missing capability reported by E-CAPABILITY. */
  readonly waits?: string;
  readonly sql?: string;
  /** Canonical source for the query plan (spec §5.4), when the plan builds. */
  readonly source?: string;
  /** Rungs 2–4: plan hash (spec §3.1); absent if the plan does not build. */
  readonly planHash?: string;
  readonly params?: readonly { readonly name: string; readonly type: string; readonly value: unknown }[];
  readonly rows?: readonly Row[];
  /** Rung 2: engine rejection message (treated as a compiler bug and fails tests). */
  readonly error?: string;
}

export function load(rows: Rows, target?: ConstructorParameters<typeof Engine>[0]): Engine {
  const engine = new Engine(target);
  engine.create(DATABASE);
  for (const table of Object.keys(rows) as TableName[]) {
    engine.exec(ddl(table));
    engine.load(`${DATABASE}.\`${table}\``, rows[table]);
  }
  for (const stmt of dictionaryDdl()) engine.exec(stmt);
  return engine;
}

const dogfoodSnapshot = committed(COMMITTED.dogfood);
const probedCaps = new WeakMap<Engine, Promise<Capabilities>>();

function capabilitiesOf(engine: Engine): Promise<Capabilities> {
  let promise = probedCaps.get(engine);
  if (!promise) {
    promise = engine.transport().probe().then((r) => r.capabilities);
    probedCaps.set(engine, promise);
  }
  return promise;
}

function formatCell(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") {
    if ("ticks" in value && "precision" in value && "toISOString" in value) {
      return (value as { toISOString(): string }).toISOString().replace("T", " ").replace(/Z$/, "");
    }
    if ("days" in value && "toISOString" in value) {
      return (value as { toISOString(): string }).toISOString();
    }
    if ("unscaled" in value && "scale" in value) {
      return String(value);
    }
  }
  return String(value);
}

function tableToRows(result: Table<Record<string, never>>): Row[] {
  const cols = result.columns.map((info) => ({ name: info.name, col: result.col(info.name as never) }));
  const out: Row[] = [];
  for (let i = 0; i < result.numRows; i++) {
    const row: Row = {};
    for (const { name, col } of cols) row[name] = formatCell(col.get(i));
    out.push(row);
  }
  return out;
}

/** `now` anchors relative-time queries (`stale`, last 7 days) to either the fixture timestamp or the live run time. */
export async function ask(question: Question, engine: Engine, now: string): Promise<Answer> {
  const { id, asks } = question;
  let frame;
  let compiled;
  let source: string | undefined;
  try {
    frame = question.frame();
    source = toSource(frame.toIR());
    // Pass one shared timestamp to every query; only relative-time queries consume it (§11.3).
    compiled = frame.sql({ now });
  } catch (error) {
    if (error instanceof ChdfError && error.code === "E-CAPABILITY") return { id, asks, rung: 1, ...(source === undefined ? {} : { source }), waits: error.message.replace(/^E-CAPABILITY: /, "").replace(/ is specified but not implemented yet\..*$/, "") };
    throw error;
  }
  const { sql, params, planHash } = compiled;
  try {
    const caps = await capabilitiesOf(engine);
    const conn = buildConnection(dogfoodSnapshot, caps, engine.transport(), { now: () => now });
    const result = await conn.attach(frame as never).collect();
    return { id, asks, rung: 4, source, sql, planHash, params, rows: tableToRows(result as unknown as Table<Record<string, never>>) };
  } catch (error) {
    return { id, asks, rung: 2, source, sql, planHash, params, error: String(error).split("\n")[0]! };
  }
}

// ---- rendering ---------------------------------------------------------------

const cell = (value: string | null): string => (value === null ? "" : value.replace(/\|/g, "\\|"));

/** Columns holding issue or PR numbers; formatted as `#n` so GitHub auto-links them. */
const REFERENCES = new Set(["number", "pull", "closes", "issue"]);

export function table(rows: readonly Row[], empty = "_Nothing._"): string {
  const first = rows[0];
  if (!first) return empty;
  const names = Object.keys(first);
  return [`| ${names.join(" | ")} |`, `| ${names.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${names.map((name) => (REFERENCES.has(name) && row[name] && !row[name].startsWith("#") ? `#${row[name]}` : cell(row[name] ?? null))).join(" | ")} |`)].join("\n");
}

const RUNG = { 1: "written", 2: "compiles", 3: "answers", 4: "native" } as const;

/**
 * Offline catalog metadata for the primary tables via `info()` (spec §4.4):
 * column types, roles, domains, and comments from the committed snapshot.
 */
export function described(names: readonly ("issues" | "pulls" | "runs")[] = ["issues", "pulls", "runs"]): string {
  return names
    .map((name) => {
      const { fields } = db.chdf[name].info();
      return `### ${name}

${table(fields.map((field) => ({ column: field.name, type: field.typeText ?? "", roles: field.roles.join(", "), domain: said(field.domain), comment: field.comment ?? "" })))}
`;
    })
    .join("\n");
}

/** Render one golden snapshot file: query prompt, canonical source, SQL, params, and fixture rows. */
export function golden(answer: Answer): string {
  const lines = [`-- ${answer.id}: ${answer.asks}`, `-- rung ${answer.rung}, ${RUNG[answer.rung]}${answer.rung === 1 ? `. Waits for: ${answer.waits}` : ""}`];
  // Canonical source (spec §5.4) paired with the compiled SQL.
  if (answer.source) lines.push("-- source:", ...answer.source.trimEnd().split("\n").map((line) => `--   ${line}`));
  if (answer.rung === 1) return `${lines.join("\n")}\n`;
  lines.push(`-- plan ${answer.planHash}`, answer.sql ?? "");
  for (const p of answer.params ?? []) lines.push(`-- ${p.name} ${p.type} = ${JSON.stringify(p.value)}`);
  if (answer.error) lines.push(`-- the engine refused: ${answer.error}`);
  else {
    const rows = answer.rows ?? [];
    const names = Object.keys(rows[0] ?? {});
    lines.push("-- on the fixture:", ...(rows.length ? [names.join("\t"), ...rows.map((row) => names.map((name) => row[name] ?? "\\N").join("\t"))] : ["(no rows)"]).map((line) => `--   ${line}`));
  }
  return `${lines.join("\n")}\n`;
}

/** Time-dependent dogfood questions checked by `checkCausal()` (§8.2; R2 #236). */
const CAUSAL_IDS = ["ci-time-to-date", "ci-last-three", "ci-trend", "ci-latest", "merge-ci", "slow-days", "opened-weeks"] as const;

export function causalChecks(): readonly { readonly id: string; readonly asks: string; readonly cert: CausalCertificate }[] {
  const byId = new Map(questions.map((q) => [q.id, q]));
  return CAUSAL_IDS.flatMap((id) => {
    const q = byId.get(id);
    if (!q) return [];
    return [{ id, asks: q.asks, cert: q.frame().checkCausal() }];
  });
}

export function render(answers: readonly Answer[], built: Coverage, source: string): string {
  const by = new Map(answers.map((answer) => [answer.id, answer]));
  const section = (id: string, title: string, empty?: string): string => {
    const answer = by.get(id);
    if (!answer || answer.rung < 3) return "";
    return `### ${title}\n\n${table(answer.rows ?? [], empty)}\n`;
  };
  const answering = answers.filter((answer) => answer.rung >= 3).length;
  const percent = Math.round((built.built / built.total) * 100);
  const causal = causalChecks();
  return [
    `Every table here is produced by a chdf query over this repository's issues, pull requests, and workflow runs on embedded ClickHouse. Queries live in [\`dogfood/queries.ts\`](../blob/main/dogfood/queries.ts). ${source}`,
    "",
    "## The plan",
    "",
    section("plan", "Milestones", "_No milestones yet._"),
    section("next", "Ready to pick up", "_No ready issues: all open issues are blocked or in progress._"),
    section("doing", "In progress", "_Nothing is in progress._"),
    section("open-pulls", "Open pull requests", "_No open pull requests._"),
    section("closing", "Open pull requests linked to issues", "_No open pull request links a closing issue._"),
    section("in-review", "Milestone issues with an open pull request", "_No milestone issue has an open pull request closing it._"),
    section("owner", "Waiting on owner", "_Nothing is waiting on the owner._"),
    section("triage", "Open issues outside any milestone", "_All open issues have a milestone._"),
    section("kinds", "Open work by kind"),
    section("closed", "Closed in the last seven days", "_Nothing closed in the last seven days._"),
    "## The process",
    "",
    section("ci", "CI", "_No completed runs yet._"),
    section("review", "Pull requests"),
    section("friction", "Friction found by dogfooding"),
    section("laws", "LAWS.md coverage by due milestone"),
    "## The data",
    "",
    "Catalog metadata known offline via `info()` before querying any rows:",
    "",
    described(),
    "## The tool",
    "",
    `**${built.built} of ${built.total}** specified contract members are built (${percent}%), verified by probing the library against the contracts.`,
    "",
    "| area | built | specified |",
    "| --- | --- | --- |",
    ...built.groups.map((g) => `| ${g.group} | ${g.built} | ${g.total} |`),
    "",
    section("owed", "Unbuilt contract members by package", "_All specified contract members are built._"),
    "### Causal checks (time-dependent questions)",
    "",
    "| question | ok | findings |",
    "| --- | --- | --- |",
    ...causal.map(({ id, cert }) => {
      const notes = [
        ...cert.violations.map((v) => v.reason),
        ...(cert.opaque.length ? [`${cert.opaque.length} opaque node(s)`] : []),
      ];
      return `| \`${id}\` | ${cert.ok ? "yes" : "no"} | ${notes.length ? notes.join("; ").replace(/\|/g, "\\|") : cert.assumptions.join(", ")} |`;
    }),
    "",
    "### Performance & budgets",
    "",
    "| budget | pinned / ceiling | bound |",
    "| --- | --- | --- |",
    ...parseBudgets(readFileSync(new URL("../BUDGETS.md", import.meta.url), "utf8")).map((b) => `| \`${b.id}\` | ${b.pinned.toLocaleString("en-US")} | ${b.margin === "ceiling" ? "ceiling" : `±${b.margin * 100}%`} |`),
    "",
    "Completed performance and bundle work: `#170` (L13 wide-chain SQL), `#268` (PERF1 Pass 2 projection pushdown), `#269` (PERF2 `arrayMap` / `let1`/`let2` inline optimization), `#270` (PERF3 CTE/ewm advisories).",
    "",
    `**${answering} of ${answers.length}** questions answer.`,
    "",
    "| question | rung | waits for |",
    "| --- | --- | --- |",
    ...answers.map((a) => `| ${a.asks} | ${a.rung} ${RUNG[a.rung]} | ${a.rung === 1 ? `\`${a.waits}\`` : a.error ?? ""} |`),
    "",
  ]
    .filter((line, i, all) => !(line === "" && all[i - 1] === ""))
    .join("\n");
}

// ---- the status issue --------------------------------------------------------

const TITLE = "Status";
const LABEL = "status";

async function publish(repository: string, token: string, body: string): Promise<string> {
  const api = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const request = (): Promise<Response> =>
      fetch(`https://api.github.com/repos/${repository}/${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
      });
    // Queries and tests run between the export and this write, so the pooled keep-alive socket may have
    // closed by now. Retry idempotent GET/PATCH calls once on network error; never retry POST creation.
    const response = await request().catch((error: unknown) => {
      if (!(error instanceof TypeError) || init.method === "POST") throw error;
      return request();
    });
    if (!response.ok) throw new Error(`GitHub ${response.status} on ${path}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
  const found = (await api(`issues?state=open&labels=${LABEL}&per_page=1`)) as { number: number; html_url: string }[];
  const issue = found[0]
    ? ((await api(`issues/${found[0].number}`, { method: "PATCH", body: JSON.stringify({ body }) })) as { html_url: string })
    : ((await api("issues", { method: "POST", body: JSON.stringify({ title: TITLE, body, labels: [LABEL] }) })) as { html_url: string });
  return issue.html_url;
}

if (import.meta.main) {
  const live = process.argv.includes("--live");
  const repository = process.env["GITHUB_REPOSITORY"];
  const token = process.env["GITHUB_TOKEN"];
  if (live && (!repository || !token)) throw new Error("--live needs GITHUB_REPOSITORY (owner/name) and GITHUB_TOKEN.");
  // In live mode, evaluate LAWS.md against a fresh test run and anchor relative times to the current UTC timestamp.
  const now = live ? new Date().toISOString().replace(/\.\d+Z$/, "Z") : NOW;
  const fetched = live ? await fetchRows(repository!, token!, Math.floor(Date.parse(now) / 1000)) : undefined;
  const rows: Rows = fetched ? { ...fetched, laws: lawRows(suite(readLaws(), runTests()).verdicts), members: memberRows(coverage().members, fetched.issues) } : fixture;
  const engine = load(rows);
  const answers: Answer[] = [];
  for (const question of questions) answers.push(await ask(question, engine, now));
  const commit = process.env["GITHUB_SHA"]?.slice(0, 7);
  const source = live
    ? `Updated ${now.slice(0, 16).replace("T", " ")} UTC${commit ? ` at \`${commit}\`` : ""}, on ClickHouse ${engine.version()}.`
    : "Generated from the test fixture (not live data).";
  const body = render(answers, coverage(), source);
  console.log(body);
  if (process.env["GITHUB_STEP_SUMMARY"]) appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${body}\n`);
  if (live && process.argv.includes("--issue")) console.error(`status issue: ${await publish(repository!, token!, body)}`);
  const broken = answers.filter((answer) => answer.rung === 2);
  if (broken.length) {
    for (const answer of broken) console.error(`${answer.id}: compiled SQL was rejected by ClickHouse: ${answer.error}`);
    process.exit(1);
  }
}
