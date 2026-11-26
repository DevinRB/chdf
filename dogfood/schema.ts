// The project's own data, as chdf tables. One declaration gives both the frame
// the queries are written against and the DDL the engine is loaded with, so the
// two cannot disagree.

import { t, tableRef, type SchemaSpec } from "../src/index.ts";
import { MILESTONES } from "../tools/laws.ts";

const utc = t.DateTime("UTC");

export const spec = {
  issues: {
    number: t.UInt32,
    title: t.String,
    state: t.Enum("open", "closed"),
    /** From the `kind:*` label. */
    kind: t.LowCardinality(t.Hint("package", "experiment", "decision", "friction", "bug")),
    milestone: t.LowCardinality(t.String),
    /**
     * Derived on export: closed is done, or dropped when it was closed as not planned or as a duplicate;
     * the `doing` label is doing; open with an open need is blocked; else ready.
     */
    status: t.Enum("ready", "doing", "blocked", "done", "dropped"),
    /** How many open issues it needs: the `Needs:` line of its body and GitHub's "blocked by" relation, each issue once. */
    blocked_by: t.UInt16,
    /** Who holds the claim: the first assignee, or "" when nobody is assigned. */
    assignee: t.LowCardinality(t.String),
    /** The pull request that says it closes this: an open one if there is one, else the last merged. */
    pull: t.Nullable(t.UInt32),
    /** The `owner` label: a choice or an account only the repository owner has. */
    owner: t.Bool,
    created_at: utc,
    /** The last activity on the issue, or on the open pull request that closes it. */
    active_at: utc,
    closed_at: t.Nullable(utc),
  },
  pulls: {
    number: t.UInt32,
    title: t.String,
    state: t.Enum("open", "merged", "closed"),
    created_at: utc,
    merged_at: t.Nullable(utc),
    hours_open: t.Float64,
    /** The first issue its body says it closes (`Closes #n`). */
    closes: t.Nullable(t.UInt32),
    /** The workflow runs on its head commit: any failed, else any unfinished, else any passed. */
    ci: t.Enum("passing", "failing", "pending", "none"),
  },
  runs: {
    id: t.UInt64,
    workflow: t.LowCardinality(t.String),
    event: t.LowCardinality(t.String),
    conclusion: t.LowCardinality(t.Hint("success", "failure", "cancelled", "skipped")),
    created_at: utc,
    duration_s: t.UInt32,
  },
  /** One row of LAWS.md, and what the law suite (`tools/laws.ts`) found for it. A law that falls due in two parts is two rows. */
  laws: {
    /** What a test names: `L8`, or `L8/wire` for a later part. */
    id: t.String,
    /** The law or rule the row belongs to: `L8` for both. */
    law: t.String,
    /** What a later part is called: `wire`. Empty on a law's own row. */
    part: t.LowCardinality(t.String),
    kind: t.Enum("law", "rule"),
    /** As recorded: `fixture`, `property`, or both. */
    evidence: t.LowCardinality(t.String),
    check: t.String,
    /** The milestone that cannot be closed until this row is checked. An enum, so it sorts in roadmap order. */
    due: t.Enum(...MILESTONES),
    /** A test that names it ran and passed, at no lower an evidence level than recorded. */
    checked: t.Bool,
  },
} satisfies Record<string, SchemaSpec>;

export const DATABASE = "chdf";
export const issues = tableRef(DATABASE, "issues", spec.issues);
export const pulls = tableRef(DATABASE, "pulls", spec.pulls);
export const runs = tableRef(DATABASE, "runs", spec.runs);
export const laws = tableRef(DATABASE, "laws", spec.laws);

export type TableName = keyof typeof spec;

/** The DDL for one table, from the same declaration the frame uses. */
export function ddl(table: TableName): string {
  const columns = Object.entries(spec[table]).map(([name, type]) => `\`${name}\` ${type.text}`);
  return `CREATE TABLE ${DATABASE}.\`${table}\` (${columns.join(", ")}) ENGINE = Memory`;
}
