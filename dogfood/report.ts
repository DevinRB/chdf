// The dogfood report: load the project's own data into the embedded engine,
// ask every question in queries.ts through chdf's own transport and collect(),
// and say what came back.
//
//   node dogfood/report.ts            the fixture, printed
//   node dogfood/report.ts --live     this repository's live data (GITHUB_TOKEN, GITHUB_REPOSITORY)
//   node dogfood/report.ts --live --issue   and write the result to the status issue
//
// A question is on one of four rungs, and climbs without anyone editing it:
//   1 written   it type-checks against the contracts, and waits for a capability
//   2 compiles  sql() returns; the SQL is pinned in dogfood/golden/
//   3 answers   the SQL runs on the engine; the answer on the fixture is pinned
//   4 native    collect() over chdf's own transport returns typed results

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
import { DATABASE, ddl, type TableName } from "./tables.ts";

export interface Answer {
  readonly id: string;
  readonly asks: string;
  readonly rung: 1 | 2 | 3 | 4;
  /** Rung 1: what the question waits for, in the library's own words. */
  readonly waits?: string;
  readonly sql?: string;
  /** The question's plan as canonical source (spec §5.4), where it builds one. */
  readonly source?: string;
  /** Rungs 2–4: the hash of the question's plan (spec §3.1). A question that does not build has no plan, so it has none. */
  readonly planHash?: string;
  readonly params?: readonly { readonly name: string; readonly type: string; readonly value: unknown }[];
  readonly rows?: readonly Row[];
  /** Rung 2: why the engine refused. This is a defect, and the tests fail on it. */
  readonly error?: string;
}

export function load(rows: Rows): Engine {
  const engine = new Engine();
  engine.create(DATABASE);
  for (const table of Object.keys(rows) as TableName[]) {
    engine.exec(ddl(table));
    engine.load(`${DATABASE}.\`${table}\``, rows[table]);
  }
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

/** `now` is the instant "stale" and "the last seven days" are measured from: the fixture's, or the time of a live run. */
export async function ask(question: Question, engine: Engine, now: string): Promise<Answer> {
  const { id, asks } = question;
  let frame;
  let compiled;
  let source: string | undefined;
  try {
    frame = question.frame();
    source = toSource(frame.toIR());
    // Every question is given the same instant, and only a question with a relative time reads it (§11.3).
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

/** The columns that hold an issue or a pull request number. Written `#n`, the host links them. */
const REFERENCES = new Set(["number", "pull", "closes", "issue"]);

export function table(rows: readonly Row[], empty = "_Nothing._"): string {
  const first = rows[0];
  if (!first) return empty;
  const names = Object.keys(first);
  return [`| ${names.join(" | ")} |`, `| ${names.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${names.map((name) => (REFERENCES.has(name) && row[name] ? `#${row[name]}` : cell(row[name] ?? null))).join(" | ")} |`)].join("\n");
}

const RUNG = { 1: "written", 2: "compiles", 3: "answers", 4: "native" } as const;

/**
 * What chdf knows of the tables the questions read before a row is read: `info()` of each (spec §4.4), from the catalog snapshot
 * the questions are typed by, with no request. Its type, its roles, its domain and its comment, each column as the catalog has it.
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

/** One golden file per question: what was asked, what was sent, and what came back on the fixture. */
export function golden(answer: Answer): string {
  const lines = [`-- ${answer.id}: ${answer.asks}`, `-- rung ${answer.rung}, ${RUNG[answer.rung]}${answer.rung === 1 ? `. Waits for: ${answer.waits}` : ""}`];
  // The plan as canonical source (spec §5.4), beside the SQL it compiles to.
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
    `Every table here is a chdf query over this repository's own issues, pull requests and workflow runs, run on an embedded ClickHouse. The questions are in [\`dogfood/queries.ts\`](../blob/main/dogfood/queries.ts). ${source}`,
    "",
    "## The plan",
    "",
    section("plan", "Milestones", "_No milestones yet._"),
    section("next", "Ready to pick up", "_Nothing is ready: everything open is blocked or in flight._"),
    section("doing", "In flight", "_Nothing is in flight._"),
    section("open-pulls", "Open pull requests", "_No pull request is open._"),
    section("closing", "What the open pull requests close", "_No open pull request says which issue it closes._"),
    section("in-review", "Issues in a milestone with an open pull request", "_No issue in a milestone has an open pull request that closes it._"),
    section("owner", "Waiting on the owner", "_Nothing needs the owner._"),
    section("triage", "Open and not in the plan", "_Everything open has a milestone._"),
    section("kinds", "Open work by kind"),
    section("closed", "Closed in the last seven days", "_Nothing closed in the last seven days._"),
    "## The process",
    "",
    section("ci", "CI", "_No completed runs yet._"),
    section("review", "Pull requests"),
    section("friction", "Friction found by dogfooding"),
    section("laws", "Rows of LAWS.md checked at their recorded evidence, by the milestone that cannot close without them"),
    "## The data",
    "",
    "What chdf knows of the tables the questions read, before it reads a row: `info()` of three of them.",
    "",
    described(),
    "## The tool",
    "",
    `**${built.built} of ${built.total}** specified members are built (${percent}%), measured by probing the library against the contracts.`,
    "",
    "| area | built | specified |",
    "| --- | --- | --- |",
    ...built.groups.map((g) => `| ${g.group} | ${g.built} | ${g.total} |`),
    "",
    section("owed", "Members not built, by the package that builds them", "_Every member the contracts specify is built._"),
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
    "Tracked performance & bundle work: `#268` (PERF1 Pass 2 projection pushdown), `#269` (PERF2 `arrayMap` benchmark), `#270` (PERF3 CTE/ewm advisories), `#170` (L13 wide-chain SQL).",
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
    // The questions and the test run sit between the export and this write, and by then the host has closed the
    // connection the export left in the pool. A request that never reached it is sent once more, on a new one.
    // Reading the issue and replacing its body can be repeated; creating one cannot, so that is not retried.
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
  // Live, the laws are LAWS.md against a test run of this checkout, as in the `laws` gate.
  // The only clock in the report: a live run is measured from when it ran, the fixture from its own instant.
  const now = live ? new Date().toISOString().replace(/\.\d+Z$/, "Z") : NOW;
  // Live, the members are the probe of this checkout against the issues as they are now.
  const fetched = live ? await fetchRows(repository!, token!, Math.floor(Date.parse(now) / 1000)) : undefined;
  const rows: Rows = fetched ? { ...fetched, laws: lawRows(suite(readLaws(), runTests()).verdicts), members: memberRows(coverage().members, fetched.issues) } : fixture;
  const engine = load(rows);
  const answers: Answer[] = [];
  for (const question of questions) answers.push(await ask(question, engine, now));
  const commit = process.env["GITHUB_SHA"]?.slice(0, 7);
  const source = live
    ? `Updated ${now.slice(0, 16).replace("T", " ")} UTC${commit ? ` at \`${commit}\`` : ""}, on ClickHouse ${engine.version()}.`
    : "This run used the fixture, not live data.";
  const body = render(answers, coverage(), source);
  console.log(body);
  if (process.env["GITHUB_STEP_SUMMARY"]) appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${body}\n`);
  if (live && process.argv.includes("--issue")) console.error(`status issue: ${await publish(repository!, token!, body)}`);
  const broken = answers.filter((answer) => answer.rung === 2);
  if (broken.length) {
    for (const answer of broken) console.error(`${answer.id}: compiles, and the engine refused it: ${answer.error}`);
    process.exit(1);
  }
}
