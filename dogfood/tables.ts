// The project's own data, as tables on the engine. This file is the one
// declaration that creates them: the DDL the engine is loaded with, and what a
// person says of them that no schema can (the kinds of work and the conclusions
// of a run, as declared lists).
//
// It is not what the questions are typed from. That is the catalog snapshot
// pulled from the engine these statements create (`catalog.json`, with its
// types in `catalog.d.ts`; `model.ts` loads it), so the questions meet the
// tables as any user of chdf meets a database: through `db.chdf.issues`.
// `node tools/pull.ts` pulls again after this file changes, and
// test/catalog.test.ts fails until it has.

import { count, expr, fn, t, tableRef, where, type RoleOverlay, type TableSemanticsOverlay } from "../src/index.ts";
import { semanticOverlay } from "../src/model.ts";
import { MILESTONES } from "../tools/laws.ts";

export const DATABASE = "chdf";

const utc = "DateTime('UTC')";
const labels = (...names: readonly string[]): string => `Enum8(${names.map((name, i) => `'${name}' = ${i + 1}`).join(", ")})`;
const column = (text: string, comment?: string): { readonly text: string; readonly comment?: string } => (comment === undefined ? { text } : { text, comment });

/** Each table's columns, in order: the server type of each, and what the column means where its name does not say. */
export const spec = {
  issues: {
    number: column("UInt32"),
    title: column("String"),
    state: column(labels("open", "closed")),
    dropped: column("Bool", "Closed as not planned or as a duplicate (state_reason in not_planned, duplicate)."),
    kind: column("LowCardinality(String)", "From the kind:* label."),
    milestone: column("LowCardinality(String)"),
    assignee: column("LowCardinality(String)", "Who holds the claim: the first assignee, or empty when nobody is assigned."),
    owner: column("Bool", "The owner label: a choice or an account only the repository owner has."),
    labels: column("Array(LowCardinality(String))", "All labels on the issue."),
    created_at: column(utc),
    updated_at: column(utc, "Last update timestamp on the issue itself."),
    closed_at: column(`Nullable(${utc})`),
  },
  /** Issue dependency edges extracted from `Needs: #n` lines and GitHub's blocked-by relation (#80). */
  needs: {
    issue: column("UInt32", "The issue that declares or carries the dependency."),
    blocker_issue: column("Nullable(UInt32)", "The blocking issue number in this repository, or NULL for a cross-repository blocker."),
    blocker_key: column("String", "Unique key for the blocker: its number in this repository, or repository_url#number for another repository."),
    external_open: column("Bool", "Whether a cross-repository blocker is open according to GitHub; false for in-repository blockers."),
  },
  pulls: {
    number: column("UInt32"),
    title: column("String"),
    state: column(labels("open", "merged", "closed")),
    created_at: column(utc),
    updated_at: column(utc, "Last update timestamp on the pull request."),
    merged_at: column(`Nullable(${utc})`),
    closed_at: column(`Nullable(${utc})`),
    closes: column("Nullable(UInt32)", "The first issue its body says it closes (Closes #n)."),
    head_sha: column("String", "Head commit SHA of the pull request."),
  },
  runs: {
    id: column("UInt64"),
    workflow: column("LowCardinality(String)"),
    event: column("LowCardinality(String)"),
    status: column("LowCardinality(String)", "Workflow run status (completed, in_progress, queued, etc.)."),
    conclusion: column("LowCardinality(String)"),
    created_at: column(utc),
    duration_s: column("UInt32"),
    head_sha: column("String", "Head commit SHA the workflow run executed on."),
  },
  /** One row of LAWS.md, and what the law suite (`tools/laws.ts`) found for it. A law that falls due in two parts is two rows. */
  laws: {
    id: column("String", "What a test names: L8, or L8/wire for a later part."),
    law: column("String", "The law or rule the row belongs to: L8 for both."),
    part: column("LowCardinality(String)", "What a later part is called: wire. Empty on a law's own row."),
    kind: column(labels("law", "rule")),
    evidence: column("LowCardinality(String)", "As recorded: fixture, property, or both."),
    check: column("String"),
    due: column(labels(...MILESTONES), "The milestone that cannot be closed until this row is checked. An enum, so it sorts in roadmap order."),
    checked: column("Bool", "A test that names it ran and passed, at no lower an evidence level than recorded."),
  },
  /** One member the contracts specify, and what the probe (`dogfood/coverage.ts`) found for it. */
  members: {
    name: column("String", "As the contracts name it: Frame.collect, or a function of the entry point."),
    area: column("LowCardinality(String)", "The group the probe counts it in: Frame verbs, Expressions, Results."),
    built: column("Bool", "A real call of it does what it is for. One that refuses by name is specified, and not built."),
    package: column("LowCardinality(String)", "For a member that is not built, what the plan calls the package that builds it: A7, W2. Empty for one that is built."),
    issue: column("Nullable(UInt32)", "The issue of that package. NULL for a member that is built."),
    issue_state: column(`Nullable(${labels("open", "closed", "unknown")})`, "Whether that issue is open. A member that waits for a closed issue was left behind; unknown is an issue the export did not read."),
  },
  /** Daily CI workflow rollup table using ClickHouse SimpleAggregateFunction storage wrappers (decision 0110, #131). */
  run_daily: {
    day: column(utc, "Start of UTC day."),
    workflow: column("LowCardinality(String)"),
    runs: column("SimpleAggregateFunction(sum, UInt64)", "Completed workflow runs on this day."),
    total_duration_s: column("SimpleAggregateFunction(sum, UInt64)", "Cumulative run duration in seconds."),
    slowest_s: column("SimpleAggregateFunction(max, UInt32)", "Longest single run on this day in seconds."),
  },
} as const;

export type TableName = keyof typeof spec;

/**
 * What a person says of the tables that no schema can (spec §4.2, §4.3, §8).
 *
 * Declared lists: what the values usually are. They suggest and advise and never restrict, because a `kind:*` label
 * nobody listed is still a kind.
 *
 * Roles: which column is the time a row happened at, what identifies a row, and which numbers add up. An issue and a
 * pull request are one row a number. Two runs of a workflow can start in one second, and their ids tell them apart.
 */
export const annotations: readonly RoleOverlay[] = [
  { database: DATABASE, table: "issues", roles: { entityKeys: ["number"], eventTime: "created_at", uniqueOrder: true, uniqueKeys: true, dimensions: [["kind", { values: ["package", "experiment", "decision", "friction", "bug"] }]] } },
  {
    database: DATABASE,
    table: "pulls",
    roles: {
      entityKeys: ["number"],
      eventTime: "created_at",
      uniqueOrder: true,
      uniqueKeys: true,
      dimensions: [["closes", { labels: { dictionary: `${DATABASE}.issue_labels`, attribute: "title" } }]],
    },
  },
  {
    database: DATABASE,
    table: "runs",
    roles: { entityKeys: ["workflow"], eventTime: "created_at", tieBreakSeq: "id", measures: [["duration_s", { kind: "additive", unit: "s" }]], dimensions: [["conclusion", { values: ["success", "failure", "cancelled", "skipped"] }]] },
  },
];

/**
 * Declarative semantic layer for the project's own tables (spec §4.3, decision 0082):
 * named measures, derived dimensions, and declared m:1 relations stored in `dogfood/catalog.json`
 * and typed in `dogfood/catalog.d.ts` (`ChdfSemantics`) by `node tools/pull.ts`.
 */
const semanticFrames = {
  [DATABASE]: {
    issues: tableRef(DATABASE, "issues", {
      number: t.UInt32,
      state: t.Enum("open", "closed"),
      dropped: t.Bool,
      kind: t.LowCardinality(t.String),
      milestone: t.LowCardinality(t.String),
      labels: t.Array(t.LowCardinality(t.String)),
      created_at: t.DateTime("UTC"),
      updated_at: t.DateTime("UTC"),
      closed_at: t.Nullable(t.DateTime("UTC")),
    }),
    pulls: tableRef(DATABASE, "pulls", {
      number: t.UInt32,
      title: t.String,
      state: t.Enum("open", "merged", "closed"),
      created_at: t.DateTime("UTC"),
      updated_at: t.DateTime("UTC"),
      merged_at: t.Nullable(t.DateTime("UTC")),
      closed_at: t.Nullable(t.DateTime("UTC")),
      closes: t.Nullable(t.UInt32),
      head_sha: t.String,
    }),
    runs: tableRef(DATABASE, "runs", {
      id: t.UInt64,
      workflow: t.LowCardinality(t.String),
      event: t.LowCardinality(t.String),
      status: t.LowCardinality(t.String),
      conclusion: t.LowCardinality(t.String),
      created_at: t.DateTime("UTC"),
      duration_s: t.UInt32,
      head_sha: t.String,
    }),
    laws: tableRef(DATABASE, "laws", {
      id: t.String,
      law: t.String,
      due: t.Enum(...MILESTONES),
      checked: t.Bool,
    }),
  },
};

export const semantics: readonly TableSemanticsOverlay[] = semanticOverlay(semanticFrames, {
  chdf: {
    runs: {
      measures: {
        runs: count(),
        failed: count().where(where`conclusion = 'failure'`),
        fail_rate: expr`round(${count().where(where`conclusion = 'failure'`)} / count(), 4)`,
        mean_s: expr`round(mean(duration_s), 2)`,
        p95_s: expr`round(quantile(duration_s, 0.95), 2)`,
        slowest_s: expr`max(duration_s)`,
        range_ratio: expr`round((max(duration_s) - min(duration_s)) / mean(duration_s), 4)`,
      },
      dimensions: (r) => ({
        hour: r.created_at.dt.hour(),
      }),
    },
    pulls: {
      measures: (r) => ({
        merged: count(),
        median_hours: r.merged_at.dt.diff(r.created_at, "h").median().round(2),
        slowest_hours: r.merged_at.dt.diff(r.created_at, "h").max().round(2),
      }),
      relations: {
        issue: { to: { table: "issues" }, on: { closes: "number" }, expect: "m:1" },
        latest_run: { kind: "asof", to: { table: "runs" }, time: ["merged_at", "created_at"], tolerance: "24h", tieBreak: "id" },
      },
    },
    issues: {
      measures: {
        open: count(),
        closed: count(),
        opened: count(),
      },
      dimensions: (r) => ({
        week: fn.toMonday!(r.created_at).as(t.Date),
      }),
    },
    laws: {
      measures: (r) => ({
        checked: count().where(r.checked),
        rows: count(),
      }),
    },
  },
});

const quoted = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;

/** The statement that creates one table. */
export function ddl(table: TableName): string {
  const columns = Object.entries(spec[table] as Record<string, { text: string; comment?: string }>).map(([name, { text, comment }]) => `\`${name}\` ${text}${comment === undefined ? "" : ` COMMENT ${quoted(comment)}`}`);
  const engine = table === "run_daily" ? "AggregatingMergeTree ORDER BY (workflow, day)" : "Memory";
  return `CREATE TABLE ${DATABASE}.\`${table}\` (${columns.join(", ")}) ENGINE = ${engine}`;
}

/** Dictionary statements created alongside the dogfood tables (O-20, decision 0111). */
export function dictionaryDdl(): readonly string[] {
  return [
    `CREATE DICTIONARY ${DATABASE}.\`issue_labels\` (\`number\` UInt64, \`title\` String DEFAULT '', \`milestone\` String DEFAULT '') PRIMARY KEY number SOURCE(CLICKHOUSE(DB ${quoted(DATABASE)} TABLE 'issues')) LAYOUT(FLAT()) LIFETIME(0)`,
  ];
}

/** The database and its tables, empty, on `engine`. */
export function create(engine: { create(database: string): void; exec(statement: string): void }): void {
  engine.create(DATABASE);
  for (const table of Object.keys(spec) as TableName[]) engine.exec(ddl(table));
  for (const stmt of dictionaryDdl()) engine.exec(stmt);
}
