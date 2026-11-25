// The project's own data, as chdf tables. One declaration gives both the frame
// the queries are written against and the DDL the engine is loaded with, so the
// two cannot disagree.

import { t, tableRef, type SchemaSpec } from "../src/index.ts";

const utc = t.DateTime("UTC");

export const spec = {
  issues: {
    number: t.UInt32,
    title: t.String,
    state: t.Enum("open", "closed"),
    /** From the `kind:*` label. */
    kind: t.LowCardinality(t.Hint("package", "experiment", "decision", "friction", "bug")),
    milestone: t.LowCardinality(t.String),
    /** Derived on export: closed is done; open with an open `Needs:` is blocked; the `doing` label is doing; else ready. */
    status: t.Enum("ready", "doing", "blocked", "done"),
    blocked_by: t.UInt16,
    /** The `owner` label: a choice or an account only the repository owner has. */
    owner: t.Bool,
    created_at: utc,
    closed_at: t.Nullable(utc),
  },
  pulls: {
    number: t.UInt32,
    title: t.String,
    state: t.Enum("open", "merged", "closed"),
    created_at: utc,
    merged_at: t.Nullable(utc),
    hours_open: t.Float64,
  },
  runs: {
    id: t.UInt64,
    workflow: t.LowCardinality(t.String),
    event: t.LowCardinality(t.String),
    conclusion: t.LowCardinality(t.Hint("success", "failure", "cancelled", "skipped")),
    created_at: utc,
    duration_s: t.UInt32,
  },
} satisfies Record<string, SchemaSpec>;

export const DATABASE = "chdf";
export const issues = tableRef(DATABASE, "issues", spec.issues);
export const pulls = tableRef(DATABASE, "pulls", spec.pulls);
export const runs = tableRef(DATABASE, "runs", spec.runs);

export type TableName = keyof typeof spec;

/** The DDL for one table, from the same declaration the frame uses. */
export function ddl(table: TableName): string {
  const columns = Object.entries(spec[table]).map(([name, type]) => `\`${name}\` ${type.text}`);
  return `CREATE TABLE ${DATABASE}.\`${table}\` (${columns.join(", ")}) ENGINE = Memory`;
}
