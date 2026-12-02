// The questions this project asks of its own data, written in chdf.
//
// Every question is a thunk, because some use verbs the contracts specify and
// the build does not have yet. Those still have to type-check here, which is
// rung 1 of the ladder in dogfood/README.md. A question climbs on its own as the
// tool grows: nobody edits this file to promote it.
//
// A question that measures from "now" says so with a relative time, `ago()` or
// `last()` (§11.3). Nothing here reads a clock: the report gives every question
// the same instant, `sql({ now })`, the fixture's or the time of a live run.

import { ago, count, desc, expr, law, lit, param, rank, t, where, type AnyFrame } from "../src/index.ts";
import { ts } from "../src/packs/ts.ts";
import { db, sdb } from "./model.ts";

const { issues, members, pulls, runs } = db.chdf;

export interface Question {
  readonly id: string;
  readonly asks: string;
  readonly frame: () => AnyFrame;
}

/** A claim with no activity for this long is stale. */
export const STALE_DAYS = 3;
/** How far back "what closed" looks. */
export const CLOSED_DAYS = 7;

export const questions: readonly Question[] = [
  {
    id: "plan",
    asks: "Where does each milestone stand?",
    frame: () =>
      issues
        .filter((r) => r.milestone.ne(""))
        .groupBy("milestone")
        .agg((r) => ({
          done: count().where(r.status.is.done),
          doing: count().where(r.status.is.doing),
          ready: count().where(r.status.is.ready),
          blocked: count().where(r.status.is.blocked),
          dropped: count().where(r.status.is.dropped),
          total: count(),
        }))
        .sortBy("milestone"),
  },
  {
    id: "next",
    asks: "What can be picked up now?",
    frame: () =>
      issues
        .filter((r) => [r.status.is.ready, r.milestone.ne(""), r.owner.not()])
        .select("number", "title", "kind", "milestone")
        .sortBy("milestone", "number")
        .limit(10),
  },
  {
    id: "owner",
    asks: "What is waiting on the owner?",
    frame: () =>
      issues
        .filter((r) => [r.state.is.open, r.owner])
        .select("number", "title", "status")
        .sortBy("number"),
  },
  {
    id: "owner-decisions",
    asks: "Which issues carry both the owner and kind:decision labels, and how many labels does each have?",
    // Exercises A18 Array lowerings (`arr.contains` and `arr.len`) on `issues.labels` (#152).
    frame: () =>
      issues
        .filter((r) => [r.labels.arr.contains("owner"), r.labels.arr.contains("kind:decision")])
        .select((r) => ({ number: r.number, title: r.title, status: r.status, label_count: r.labels.arr.len() }))
        .sortBy("number"),
  },
  {
    id: "triage",
    asks: "What is open and not in the plan?",
    frame: () =>
      issues
        .filter({ state: "open", milestone: "" })
        .select("number", "title", "kind")
        .sortBy("number"),
  },
  {
    id: "doing",
    asks: "What is in flight, who holds it, and has the claim gone stale?",
    frame: () =>
      issues
        .filter({ status: "doing" })
        .assign((r) => ({ stale: r.active_at.lt(ago(`${STALE_DAYS}d`)) }))
        .select("number", "title", "milestone", "assignee", "pull", "stale")
        .sortBy("number"),
  },
  {
    id: "open-pulls",
    asks: "Which pull requests are open, for how long, and what does CI say?",
    frame: () => pulls.filter({ state: "open" }).select("number", "title", "closes", "hours_open", "ci").sortBy("number"),
  },
  {
    id: "closing",
    asks: "Which open pull requests say which issue they close, and where does that issue stand?",
    // A pull request names the issue it closes; issues are told apart by their number, which no two share. The model says that of
    // the number and the time an issue was opened together (dogfood/tables.ts), so the join states it of the number alone.
    frame: () =>
      pulls
        .filter({ state: "open" }, (r) => r.closes.notNull())
        .select({ pull: "number", title: "title", number: "closes" })
        .leftJoin(issues.select({ number: "number", closes_title: "title", status: "status", milestone: "milestone" }), { on: "number", expect: "m:1" })
        .sortBy("pull"),
  },
  {
    id: "closing-validated",
    asks: "Which open pull requests close an issue, with uniqueness validated at run time?",
    // Uses expect(law.unique(...), { check: true }) and join({ validate: true }) (W4): sql().checks holds both queries.
    frame: () =>
      pulls
        .filter({ state: "open" }, (r) => r.closes.notNull())
        .select({ pull: "number", number: "closes" })
        .expect(law.unique("pull"), { check: true })
        .leftJoin(issues.select("number", "status"), { on: "number", expect: "m:1", validate: true })
        .sortBy("pull"),
  },
  {
    id: "unclaimed",
    asks: "Which ready or in-flight issues in a milestone have no open pull request closing them?",
    // Exercises SYN1 ergonomics end to end: record-shorthand filter with array isIn, mapped-key antiJoin,
    // record-shorthand select rename/project, and callback sortBy with .asc()/.desc().
    frame: () =>
      issues
        .filter({ state: "open", status: ["ready", "doing"] }, (r) => r.milestone.ne(""))
        .antiJoin(pulls.filter({ state: "open" }, (r) => r.closes.notNull()), { on: { number: "closes" } })
        .select({ issue: "number", title: "title", milestone: "milestone", status: "status" })
        .sortBy((r) => [r.milestone.asc(), r.issue.desc()]),
  },
  {
    id: "landed",
    asks: "Which pull requests say which issue they close, and in which milestone did each merged one land?",
    // A left join whose condition reads its left side (S6): a pull request that is open or was closed unmerged keeps its row, and
    // meets no issue, so it has no milestone.
    frame: () =>
      pulls
        .filter((r) => r.closes.notNull())
        .select({ pull: "number", state: "state", number: "closes" })
        .leftJoin(issues.select("number", "milestone"), { on: "number", expect: "m:1", where: (p) => p.state.is.merged })
        .sortBy("pull"),
  },
  {
    id: "done-when",
    asks: "When was each closed issue done: the later of its closing and the merge of the pull request that closes it?",
    // Each side says when its rows are known, and the join keeps the later of the two (§8.1, decision 0062): an issue closed by
    // hand, with no pull request merged for it, keeps its own.
    frame: () =>
      issues
        .filter({ state: "closed" })
        .select({ number: "number", title: "title", done: "closed_at" })
        .withRoles({ knownAt: { column: "done" } })
        .leftJoin(pulls.filter({ state: "merged" }).select({ number: "closes", pull: "number", done: "merged_at" }).withRoles({ knownAt: { column: "done" } }), { on: "number", knownAt: "later" })
        .select("number", "title", "pull", "done")
        .sortBy("number", "pull"),
  },
  {
    id: "in-review",
    asks: "Which issues in a milestone have an open pull request that says it closes them?",
    // Filtered after the join, as the question reads: pass 2 moves the milestone into the issues and the state into the pulls.
    frame: () =>
      issues
        .select("number", "title", "milestone")
        .join(pulls.select({ number: "closes", pull: "number", state: "state" }), { on: "number", expect: "1:m" })
        .filter((r) => [r.milestone.ne(""), r.state.is.open])
        .select("milestone", "number", "title", "pull")
        .sortBy("milestone", "number", "pull"),
  },
  {
    id: "closed",
    asks: "What closed in the last seven days?",
    // The last seven days of closed_at: from seven days before now, up to now (§11.3).
    frame: () =>
      issues
        .last(`${CLOSED_DAYS}d`, { on: "closed_at" })
        .filter({ state: "closed" })
        .select("number", "title", "status", "pull", "closed_at")
        .sortBy(desc("closed_at"), "number"),
  },
  {
    id: "kinds",
    asks: "What kinds of work are open?",
    frame: () => issues.filter({ state: "open" }).valueCounts("kind"),
  },
  {
    id: "open-by",
    asks: "How much is open in each milestone, of one kind of work or of every kind?",
    // One query for both: the kind is optional and left unbound, so it compiles behind its presence flag and
    // whoever runs it sets it or omits it (S26, spec §10). The report omits it. This refused until issue #53 was fixed.
    frame: () =>
      issues
        .filter({ state: "open" }, where`milestone != ''`, { kind: param.optional("kind") })
        .groupBy("milestone")
        .agg({ open: count() })
        .sortBy("milestone"),
  },
  {
    id: "open-either",
    asks: "How much is open of one kind of work or in one milestone, whichever is named, or in all?",
    // Either parameter, both or neither: an `or` whose every operand may be omitted, which goes when both are and is then no
    // restriction. The two forms of a presence flag could not say that, and this refused until decision 0032 gave them a guard
    // (issue #125). The report omits both.
    frame: () =>
      issues
        .filter({ state: "open" }, (r) => r.kind.eq(param.optional("kind")).or(r.milestone.eq(param.optional("milestone"))))
        .agg({ open: count() }),
  },
  {
    id: "friction",
    asks: "How much friction has dogfooding found, and how much is fixed?",
    frame: () =>
      issues
        .filter({ kind: "friction" })
        .agg((r) => ({
          found: count(),
          fixed: count().where(r.status.is.done),
          dropped: count().where(r.status.is.dropped),
          open: count().where(r.state.is.open),
        })),
  },
  {
    id: "ci",
    asks: "Is CI fast and green?",
    frame: () =>
      sdb.chdf.runs
        .summarize({ by: "workflow", measures: ["runs", "failed", "mean_s", "p95_s", "slowest_s"] })
        // One row a workflow: the grouping proves it, and a later change that breaks it is E-LAW where the plan compiles (§8.3).
        .expect(law.unique("workflow")),
  },
  {
    id: "ci-rates",
    asks: "What is each workflow's failure rate and duration spread relative to its mean?",
    frame: () => sdb.chdf.runs.summarize({ by: "workflow", measures: ["runs", "fail_rate", "range_ratio"] }),
  },
  {
    id: "ci-spread",
    asks: "How steady is each workflow's run time: the spread of its durations, and how many different durations it has had?",
    frame: () =>
      runs
        .groupBy("workflow")
        .agg((r) => ({ runs: count(), sd_s: r.duration_s.std(), durations: r.duration_s.count().distinct() }))
        .sortBy("workflow"),
  },
  {
    id: "review",
    asks: "How long does a pull request stay open?",
    frame: () => sdb.chdf.pulls.summarize({ where: { state: "merged" }, measures: ["merged", "median_hours", "slowest_hours"] }),
  },
  {
    id: "pulls-by-milestone",
    asks: "How many merged pull requests landed in each milestone, and how long did they stay open?",
    // Exercises SYN3 declared m:1 relation summarization (`pulls.issue -> issues`) with §8.4 uniqueness proof.
    frame: () =>
      sdb.chdf.pulls.summarize({
        where: [{ state: "merged" }, (r) => r.closes.notNull()],
        by: "issue.milestone",
        measures: ["merged", "median_hours"],
      }),
  },
  {
    id: "off-budget",
    asks: "Which runs were furthest from a one-minute run, either way?",
    frame: () =>
      runs
        .select((r) => ({ id: r.id, workflow: r.workflow, off_s: r.duration_s.sub(60).abs() }))
        .sortBy(desc("off_s"), "id")
        .limit(3),
  },
  {
    id: "slowest",
    asks: "How long was each workflow's slowest run, in whole minutes and the seconds left over?",
    // floordiv and mod of an integer (S14): the UInt32 seconds by 60, which takes their type. Both refused until decision 0045
    // lowered them (issue #32). The seconds are a formula (spec §5.4): % is mod, and 60 takes the column's type, as in the fluent form.
    frame: () =>
      runs
        .groupBy("workflow")
        .agg((r) => ({ slowest_s: r.duration_s.max() }))
        .select((r) => ({ workflow: r.workflow, minutes: r.slowest_s.floordiv(60), seconds: expr`slowest_s % 60` }))
        .sortBy("workflow"),
  },
  {
    id: "slowest-when",
    asks: "When did each workflow's slowest run start, and how did it end? Of runs as slow, the first.",
    // An order whose keys go both ways (#210): the longest first, and of runs as long, the earliest, then the lower id, which the
    // model says tell a workflow's runs apart (dogfood/tables.ts), so the order is total.
    frame: () =>
      runs
        .groupBy("workflow")
        .agg((r) => {
          const slowest = { orderBy: [desc("duration_s"), "created_at", "id"] };
          return { started: r.created_at.first(slowest), conclusion: r.conclusion.first(slowest), duration_s: r.duration_s.max() };
        })
        .sortBy("workflow"),
  },
  {
    id: "laws",
    asks: "How many rows of LAWS.md are checked at their recorded evidence, by the milestone that needs them?",
    frame: () => sdb.chdf.laws.summarize({ by: "due", measures: ["checked", "rows"] }),
  },

  {
    id: "owed",
    asks: "Which package builds each member of the contracts that is not built yet, and has an issue that is closed left any behind?",
    frame: () =>
      members
        .filter((r) => r.built.not())
        .groupBy(["package", "issue", "issue_state"])
        .agg({ members: count() })
        .sortBy("issue"),
  },

  {
    id: "ci-last",
    asks: "How did the last run of each workflow end, when was it, and how long do its runs take, weighted to the recent ones?",
    // The order is the time a run started and its id, which the model says tell a workflow's runs apart (dogfood/tables.ts): the
    // verb writes them into the plan (spec §8.5). The smoothed time halves its weight every five runs back.
    frame: () =>
      runs
        .groupBy("workflow")
        .agg((r) => ({
          conclusion: r.conclusion.last(),
          at: r.created_at.last(),
          duration_s: r.duration_s.last(),
          smoothed_s: r.duration_s.ewm({ halflife: { rows: 5 } }),
          runs: count(),
        }))
        .sortBy("workflow"),
  },

  {
    id: "ci-time-to-date",
    asks: "How much CI time has each workflow used in all, run by run?",
    // Each workflow's runs in the order of the time they started and their id, which the model says tell them apart
    // (dogfood/tables.ts): the verb writes them into the plan (spec §8.5).
    frame: () =>
      runs
        .assign((r) => ({ total_s: r.duration_s.sum().cum({ by: "workflow" }) }))
        .select("workflow", "created_at", "id", "duration_s", "total_s")
        .sortBy("workflow", "created_at", "id"),
  },

  {
    id: "ci-last-three",
    asks: "How long did each workflow's last three runs take on average, run by run, once it has had three?",
    // The runs in the order the model gives (dogfood/tables.ts), which the verb writes into the plan (spec §8.5).
    frame: () =>
      runs
        .assign((r) => ({ last3_s: r.duration_s.mean().roll({ rows: 3, by: "workflow", minPeriods: 3 }) }))
        .select("workflow", "created_at", "id", "duration_s", "last3_s")
        .sortBy("workflow", "created_at", "id"),
  },

  {
    id: "slowest-runs",
    asks: "Which were each workflow's three slowest runs, runs as slow sharing a place?",
    frame: () =>
      runs
        .assign({ place: rank({ orderBy: desc("duration_s") }).over({ by: "workflow" }) })
        .filter(where`place <= 3`)
        .select("workflow", "place", "id", "duration_s")
        .sortBy("workflow", "place", "id"),
  },

  {
    id: "ci-latest",
    asks: "How did each workflow's latest run end, and how did its duration change from the run before it?",
    // Exercises T4 `diff()` (taking `by: ["workflow"]` and `orderBy: ["created_at", "id"]` from roles, §8.5)
    // composed with `latestBy()` (taking every attribute from one winning row, S10).
    frame: () =>
      runs
        .assign((r) => ({ delta_s: r.duration_s.diff() }))
        .latestBy({ key: "workflow", orderBy: ["created_at", "id"] })
        .select("workflow", "id", "created_at", "conclusion", "duration_s", "delta_s")
        .sortBy("workflow"),
  },

  // ---- Not compiled yet. The report says what each waits for. ------------------
  {
    id: "throughput",
    asks: "How many issues close each week?",
    frame: () => sdb.chdf.issues.summarize({ where: { state: "closed" }, every: "1w", on: "closed_at", tz: "UTC", measures: ["closed"] }),
  },
  {
    id: "ci-week",
    asks: "How has CI behaved over the last seven days?",
    // The seven days are of the time a run happened at, which the model says is `created_at` (dogfood/tables.ts): the
    // verb takes the event-time role and writes the column into the plan (spec §8.5).
    frame: () => sdb.chdf.runs.summarize({ last: "7d", by: "conclusion", measures: ["runs"] }),
  },
  {
    id: "ci-hours",
    asks: "At which hour of the day, in UTC, do CI runs start, and how many of them fail?",
    frame: () => sdb.chdf.runs.summarize({ by: "hour", measures: ["runs", "failed"] }),
  },
  {
    id: "ci-trend",
    asks: "How does each workflow's run time move: the mean of the week up to each run, and the change from the run before it?",
    frame: () =>
      runs
        .assign((r) => ({
          week_mean_s: r.duration_s.mean().roll({ window: "7d", on: "created_at", by: "workflow" }),
          change: r.duration_s.pctChange(1, { by: "workflow", orderBy: ["created_at", "id"] }),
        }))
        .select("id", "workflow", "created_at", "duration_s", "week_mean_s", "change")
        .sortBy("workflow", "created_at", "id"),
  },
  {
    id: "spec-pulls",
    asks: "How many merged pull requests changed the spec, by a title that begins with spec:, and how long were they open?",
    frame: () =>
      sdb.chdf.pulls.summarize({
        where: [{ state: "merged" }, where`str.startsWith(title, 'spec:')`],
        measures: ["merged", "median_hours"],
      }),
  },
  {
    id: "slow-days",
    asks: "Which days had CI runs slower than twice the mean?",
    frame: () =>
      runs
        .assign((r) => ({ mean_s: r.duration_s.mean().over({ by: "workflow" }) }))
        .filter(where`duration_s > mean_s * 2`)
        .select("workflow", "created_at", "duration_s"),
  },
  {
    id: "opened-weeks",
    asks: "How many issues were opened in each week, by the Monday it begins on?",
    // chdf lists no function for the start of a week, so the question calls the server's own (spec §5.5), which the catalog's
    // list of the server's functions vouches for, and states the type it gives.
    frame: () => sdb.chdf.issues.summarize({ by: "week", measures: ["opened"] }),
  },
  {
    id: "open-work",
    asks: "What work is open right now across both issues and pull requests, newest first?",
    frame: () =>
      issues
        .filter((r) => r.state.is.open)
        .select((r) => ({ kind: lit("issue", t.String), number: r.number, title: r.title, created_at: r.created_at }))
        .union(
          pulls
            .filter((r) => r.state.is.open)
            .select((r) => ({ created_at: r.created_at, title: r.title, number: r.number, kind: lit("pull", t.String) })),
        )
        .sortBy({ by: "created_at", dir: "desc" }, "kind", "number"),
  },
  {
    id: "merge-ci",
    asks: "For each merged pull request, what was the latest CI run within a day before it merged, and did it pass?",
    frame: () =>
      pulls
        .filter((r) => r.state.is.merged)
        .asofJoin(runs, {
          time: ["merged_at", "created_at"],
          tolerance: "24h",
          tieBreak: "id",
          validateMatch: { valid: (r) => r.conclusion.eq("success"), as: "ci_check" },
        })
        .select("number", "title", "workflow", "conclusion", "ci_check")
        .sortBy("number"),
  },
  {
    id: "ci-bars",
    asks: "For each workflow and day, what were the opening, slowest, fastest, and closing CI durations and run count?",
    frame: () =>
      runs
        .pipe(
          ts.ohlcv({
            on: "created_at",
            every: "1d",
            price: "duration_s",
            by: "workflow",
            orderBy: ["created_at", "id"],
          }),
        )
        .sortBy("workflow", "created_at"),
  },
  {
    id: "newest-pull-per-issue",
    asks: "Which were the two most recent pull requests linked to each issue?",
    frame: () =>
      pulls
        .filter((r) => r.closes.notNull())
        .sortBy(desc("created_at"), desc("number"))
        .limitBy(2, { by: "closes" })
        .select("closes", "number", "title", "state", "created_at"),
  },
  {
    id: "issue-pull-coverage",
    asks: "Across open issues in a milestone and open pull requests linked to an issue, which appear on both sides or on only one?",
    frame: () =>
      issues
        .filter({ state: "open" }, (r) => r.milestone.ne(""))
        .select({ issue: "number", title: "title", status: "status" })
        .join(
          pulls
            .filter({ state: "open" }, (r) => r.closes.notNull())
            .select({ issue: "closes", pull: "number", ci: "ci" }),
          { on: "issue", how: "full" },
        )
        .sortBy("issue", "pull"),
  },
];
