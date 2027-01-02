// Dogfood queries over this project's own repository data, written in chdf.
//
// Each query is wrapped in a thunk so queries referencing unbuilt verbs still
// type-check at rung 1 (see dogfood/README.md). Queries advance automatically
// as capabilities are built; nothing here is promoted by hand.
//
// Relative-time queries use `ago()` or `last()` (§11.3) rather than reading a
// clock. The report passes one fixed timestamp to every query via `sql({ now })`
// (either the fixture timestamp or the live run's timestamp).

import { aggFn, ago, agoDate, all, any, coalesce, cols, concat, concatWs, count, createModel, decodeCursor, desc, dictGet, encodeCursor, expr, formatSql, fromRequest, fromStandardSchema as fromStandardSchemaSpec, geo, greatest, law, lit, now, ntile, param, rank, rollup, rowNumber, safeValidateRequest, subquery, summarize, t, tableRef, toLocal, validateRequest, when, where, window, windowFunnel, type AnyFrame, type CatalogSnapshot, type TFloat } from "../src/index.ts";
import { defineAudienceView, renderAudienceHtml } from "../src/audience.ts";
import { inflateAvroDeflate } from "../src/compress.ts";
import { compileDataChecks, fromOdcs, toOdcs } from "../src/contracts-odcs.ts";
import { defineTable, planMigration, snapshotToDdl } from "../src/ddl.ts";
import { fromArrow, fromCsv, fromJson, fromRows } from "../src/io.ts";
import { createMcpServer, toAiTools, toLlmTools } from "../src/mcp.ts";
import { requestToSearchParams, searchParamsToRequest } from "../src/mosaic.ts";
import { fromOssie, toOssie } from "../src/ossie.ts";
import { distanceDecay, geoCrosswalk, guardCoords, parseWkb, parseWkt, toWkb, toWkt } from "../src/geo.ts";
import { PARQUET_COMPRESSORS, writeParquet } from "../src/parquet.ts";
import { sealedInfiniteQueryOptions, sealedQueryOptions } from "../src/react.ts";
import { createReceipt, createReceiptLedger, verifyReceiptChain } from "../src/receipt.ts";
import { emitFelderaSql, lineageOf, planDiff, planIncrementalization, planMvVde, seal, synthesizeBackfill, synthesizeMv } from "../src/seal.ts";
import { fromDdl, fromStandardSchema, moduleOf, typesOf } from "../src/sources.ts";
import { analytics } from "../src/packs/analytics.ts";
import { genai } from "../src/packs/genai.ts";
import { ops } from "../src/packs/ops.ts";
import { otel } from "../src/packs/otel.ts";
import { qf } from "../src/packs/qf.ts";
import { ts } from "../src/packs/ts.ts";
import snapshot from "./catalog.json" with { type: "json" };
import { db, model, sdb, semantic } from "./model.ts";

const { issues, members, needs, pulls, run_daily, runs } = db.chdf;

/** Completed workflow runs only (raw `runs` also retains in-progress runs so `pullsWithCi()` can compute `"pending"`). */
export const completedRuns = () => runs.filter({ status: "completed" });

/** Open blockers per issue, joining `needs` to `issues` on in-repo blockers and keeping open cross-repo blockers (#80). */
const openBlockers = () =>
  needs
    .leftJoin(issues.select({ blocker_issue: "number", blocker_state: "state" }), { on: "blocker_issue" })
    .filter((r) => r.blocker_state.eq("open").fillNull(false).or(r.external_open))
    .groupBy("issue")
    .agg((r) => ({ blocked_by: r.blocker_key.nunique() }));

/** Issues enriched with `blocked_by` and `status` computed via `issues.leftJoin(needs)` (#80). */
export const issuesWithStatus = () =>
  issues
    .leftJoin(openBlockers(), { on: { number: "issue" } })
    .assign((r) => ({ blocked_by: r.blocked_by.fillNull(0) }))
    .assign((r) => ({
      status: when(
        [
          [r.state.is.closed.and(r.dropped), "dropped"],
          [r.state.is.closed, "done"],
          [r.labels.arr.contains("doing"), "doing"],
          [r.blocked_by.gt(0), "blocked"],
        ],
        "ready",
      ),
    }));

const latestOpenPull = () =>
  pulls
    .filter((r) => [r.state.is.open, r.closes.notNull()])
    .latestBy({ key: "closes", orderBy: ["number"] })
    .select({ number: "closes", open_pull: "number", open_updated_at: "updated_at" });

const latestMergedPull = () =>
  pulls
    .filter((r) => [r.state.is.merged, r.closes.notNull()])
    .latestBy({ key: "closes", orderBy: ["merged_at", "number"] })
    .select({ number: "closes", merged_pull: "number" });

/** Issues enriched with `status`, `blocked_by`, closing `pull`, and `active_at` via `issues.leftJoin(pulls)` (#80). */
export const issuesWithPull = () =>
  issuesWithStatus()
    .leftJoin(latestOpenPull(), { on: "number" })
    .leftJoin(latestMergedPull(), { on: "number" })
    .assign((r) => ({
      pull: coalesce(r.open_pull, r.merged_pull),
      candidate_at: r.open_updated_at.fillNull(r.updated_at),
    }))
    .assign((r) => ({
      active_at: r.candidate_at.greatest(r.updated_at),
    }));

/** Latest workflow run per `(head_sha, workflow)` aggregated to commit CI status via `latestBy` + `when` (#80). */
const latestCommitCi = () =>
  runs
    .filter((r) => r.head_sha.ne(""))
    .latestBy({ key: ["head_sha", "workflow"], orderBy: ["created_at", "id"] })
    .groupBy("head_sha")
    .agg((r) => ({
      failed: count().where(r.conclusion.isIn(["failure", "timed_out", "startup_failure"])),
      pending: count().where(r.status.ne("completed")),
      passed: count().where(r.conclusion.eq("success")),
    }))
    .select((r) => ({
      head_sha: r.head_sha,
      ci: when(
        [
          [r.failed.gt(0), "failing"],
          [r.pending.gt(0), "pending"],
          [r.passed.gt(0), "passing"],
        ],
        "none",
      ),
    }));

/** Pull requests enriched with `ci` computed via `pulls.leftJoin(runs)` on `head_sha` (#80). */
export const pullsWithCi = () =>
  pulls
    .leftJoin(latestCommitCi(), { on: "head_sha" })
    .assign((r) => ({ ci: r.ci.fillNull("none") }));

export interface Question {
  readonly id: string;
  readonly asks: string;
  readonly frame: () => AnyFrame;
}

/** Claims with no activity for this many days are marked stale. */
export const STALE_DAYS = 3;
/** Lookback window for recently closed issues. */
export const CLOSED_DAYS = 7;

export const questions: readonly Question[] = [
  {
    id: "plan",
    asks: "Where does each milestone stand?",
    frame: () =>
      issuesWithStatus()
        .filter((r) => r.milestone.ne(""))
        .groupBy("milestone")
        .agg((r) => ({
          done: count().where(r.status.eq("done")),
          doing: count().where(r.status.eq("doing")),
          ready: count().where(r.status.eq("ready")),
          blocked: count().where(r.status.eq("blocked")),
          dropped: count().where(r.status.eq("dropped")),
          total: count(),
        }))
        .sortBy("milestone"),
  },
  {
    id: "next",
    asks: "What can be picked up now?",
    frame: () =>
      issuesWithStatus()
        .filter((r) => [r.status.eq("ready"), r.milestone.ne(""), r.owner.not()])
        .select("number", "title", "kind", "milestone")
        .sortBy("milestone", "number")
        .limit(10),
  },
  {
    id: "owner",
    asks: "What is waiting on the owner?",
    frame: () =>
      issuesWithStatus()
        .filter((r) => [r.state.is.open, r.owner])
        .select("number", "title", "status")
        .sortBy("number"),
  },
  {
    id: "owner-decisions",
    asks: "Which issues carry both the owner and kind:decision labels, and how many labels does each have?",
    // Exercises A18 Array lowerings (`arr.contains` and `arr.len`) on `issues.labels` (#152).
    frame: () =>
      issuesWithStatus()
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
      issuesWithPull()
        .filter({ status: "doing" })
        .assign((r) => ({ stale: r.active_at.lt(ago(`${STALE_DAYS}d`)) }))
        .select("number", "title", "milestone", "assignee", "pull", "stale")
        .sortBy("number"),
  },
  {
    id: "open-pulls",
    asks: "Which pull requests are open, how long have they been open, and what is their CI status?",
    frame: () =>
      pullsWithCi()
        .filter({ state: "open" })
        .select((r) => ({
          number: r.number,
          title: r.title,
          closes: r.closes,
          hours_open: now().dt.diff(r.created_at, "h").round(2),
          ci: r.ci,
        }))
        .sortBy("number"),
  },
  {
    id: "closing",
    asks: "Which open pull requests link a closing issue, and what is that issue's status?",
    // Mapped-key join (`on: { closes: "number" }`) with `issues` annotated `uniqueKeys: true` (§8.4, decision 0108):
    // `issuesWithStatus()` preserves `uniqueKeys` through its m:1 `openBlockers` leftJoin, so no `expect: "m:1"` override is required; `select` drops non-scalar `labels` (decision 0051, #194).
    frame: () =>
      pulls
        .filter({ state: "open" }, (r) => r.closes.notNull())
        .leftJoin(issuesWithStatus().select("number", "title", "status", "milestone"), { on: { closes: "number" } })
        .select({ pull: "number", title: "title", number: "closes", closes_title: "title_right", status: "status", milestone: "milestone" })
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
        .leftJoin(issuesWithStatus().select("number", "status"), { on: "number", expect: "m:1", validate: true })
        .sortBy("pull"),
  },
  {
    id: "unclaimed",
    asks: "Which ready or in-flight issues in a milestone have no open pull request closing them?",
    // Exercises SYN1 ergonomics end to end: record-shorthand filter with array isIn, mapped-key antiJoin,
    // record-shorthand select rename/project, and callback sortBy with .asc()/.desc().
    frame: () =>
      issuesWithStatus()
        .filter({ state: "open", status: ["ready", "doing"] }, (r) => r.milestone.ne(""))
        .antiJoin(pulls.filter({ state: "open" }, (r) => r.closes.notNull()), { on: { number: "closes" } })
        .select({ issue: "number", title: "title", milestone: "milestone", status: "status" })
        .sortBy((r) => [r.milestone.asc(), r.issue.desc()]),
  },
  {
    id: "landed",
    asks: "Which pull requests close an issue, and in which milestone did each merged one land?",
    // Left join with a predicate referencing the left side (S6): open or unmerged PRs remain in the output
    // with a NULL milestone.
    frame: () =>
      pulls
        .filter((r) => r.closes.notNull())
        .select({ pull: "number", state: "state", number: "closes" })
        .leftJoin(issues.select("number", "milestone"), { on: "number", expect: "m:1", where: (p) => p.state.is.merged })
        .sortBy("pull"),
  },
  {
    id: "done-when",
    asks: "When was each closed issue completed (the later of its close time and its closing PR's merge time)?",
    // Both sides declare a `knownAt` role and the join preserves the later timestamp (§8.1, decision 0062);
    // manually closed issues without a merged PR keep their own close time.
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
    asks: "Which milestone issues have an open pull request that closes them?",
    // Filtered after the join; Pass 2 pushes `milestone != ''` into `issues` and `state = 'open'` into `pulls`.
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
    // Trailing 7-day window on `closed_at` up to `now` (§11.3).
    frame: () =>
      issuesWithPull()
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
    asks: "How many issues are open per milestone, optionally filtered by kind?",
    // Unbound optional `kind` compiles behind a presence flag so callers can bind or omit it (S26, spec §10; #53).
    frame: () =>
      issues
        .filter({ state: "open" }, where`milestone != ''`, { kind: param.optional("kind") })
        .groupBy("milestone")
        .agg({ open: count() })
        .sortBy("milestone"),
  },
  {
    id: "open-either",
    asks: "How many issues are open matching an optional kind, an optional milestone, or all open issues?",
    // An `or` whose operands are both optional: drops the whole predicate when both are omitted (decision 0032, #125).
    frame: () =>
      issues
        .filter({ state: "open" }, (r) => r.kind.eq(param.optional("kind")).or(r.milestone.eq(param.optional("milestone"))))
        .agg({ open: count() }),
  },
  {
    id: "friction",
    asks: "How much friction has dogfooding found, and how much is fixed?",
    frame: () =>
      issuesWithStatus()
        .filter({ kind: "friction" })
        .agg((r) => ({
          found: count(),
          fixed: count().where(r.status.eq("done")),
          dropped: count().where(r.status.eq("dropped")),
          open: count().where(r.state.is.open),
        })),
  },
  {
    id: "ci",
    asks: "Is CI fast and green?",
    frame: () =>
      sdb.chdf.runs
        .summarize({ where: { status: "completed" }, by: "workflow", measures: ["runs", "failed", "mean_s", "p95_s", "slowest_s"] })
        // Grouping proves one row per workflow; any change breaking that fails compilation with E-LAW (§8.3).
        .expect(law.unique("workflow")),
  },
  {
    id: "ci-rates",
    asks: "What is each workflow's failure rate and duration spread relative to its mean?",
    frame: () => sdb.chdf.runs.summarize({ where: { status: "completed" }, by: "workflow", measures: ["runs", "fail_rate", "range_ratio"] }),
  },
  {
    id: "ci-spread",
    asks: "How variable is each workflow's runtime (standard deviation and distinct duration count)?",
    frame: () =>
      completedRuns()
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
    asks: "Which runs deviated furthest from one minute (faster or slower)?",
    frame: () =>
      completedRuns()
        .select((r) => ({ id: r.id, workflow: r.workflow, off_s: r.duration_s.sub(60).abs() }))
        .sortBy(desc("off_s"), "id")
        .limit(3),
  },
  {
    id: "slowest",
    asks: "How long was each workflow's slowest run, split into whole minutes and remaining seconds?",
    // Integer `floordiv` and `mod` (S14, decisions 0045, 0187, #32, #576): 60 inherits UInt32 in `expr` form (§5.4).
    frame: () =>
      completedRuns()
        .groupBy("workflow")
        .agg((r) => ({ slowest_s: r.duration_s.max() }))
        .select("workflow", { minutes: expr`floordiv(slowest_s, 60)`, seconds: expr`slowest_s % 60` })
        .sortBy("workflow"),
  },
  {
    id: "slowest-when",
    asks: "When did each workflow's slowest run start and how did it end (breaking ties by earliest run)?",
    // Mixed-direction ordering (#210): longest first, then earliest `created_at` and lowest `id` for total order.
    frame: () =>
      completedRuns()
        .groupBy("workflow")
        .agg((r) => {
          const slowest = { orderBy: [desc("duration_s"), "created_at", "id"] };
          return { started: r.created_at.first(slowest), conclusion: r.conclusion.first(slowest), duration_s: r.duration_s.max() };
        })
        .sortBy("workflow"),
  },
  {
    id: "laws",
    asks: "How many LAWS.md rows pass at their required evidence level, grouped by due milestone?",
    frame: () => {
      const byMilestone = sdb.chdf.laws
        .summarize({ by: "due", measures: ["checked", "rows"] })
        .select((r) => ({ ord: lit(0, t.UInt8), due: r.due.cast(t.String), checked: r.checked, rows: r.rows }));
      const total = sdb.chdf.laws
        .summarize({ measures: ["checked", "rows"] })
        .select((r) => ({ ord: lit(1, t.UInt8), due: lit("Total", t.String), checked: r.checked, rows: r.rows }));
      return byMilestone.union(total).sortBy("ord", "due").select("due", "checked", "rows");
    },
  },

  {
    id: "owed",
    asks: "Which packages own unbuilt contract members, and are any tied to closed issues?",
    frame: () =>
      members
        .filter((r) => r.built.not())
        .groupBy(["package", "issue", "issue_state"])
        .agg({ members: count() })
        .sortBy("issue"),
  },

  {
    id: "ci-last",
    asks: "How did each workflow's latest run end, when did it start, and what is its exponentially weighted mean duration?",
    // Uses model roles (`created_at`, `id`) for total order (§8.5); `ewm` halves weight every 5 runs.
    frame: () =>
      completedRuns()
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
    asks: "What is each workflow's cumulative CI runtime, run by run?",
    // Resolves default ordering (`created_at`, `id`) from model roles (§8.5).
    frame: () =>
      completedRuns()
        .assign((r) => ({ total_s: r.duration_s.sum().cum({ by: "workflow" }) }))
        .select("workflow", "created_at", "id", "duration_s", "total_s")
        .sortBy("workflow", "created_at", "id"),
  },

  {
    id: "ci-last-three",
    asks: "What is each workflow's rolling 3-run mean duration (once at least 3 runs exist)?",
    // Resolves default ordering from model roles (§8.5).
    frame: () =>
      completedRuns()
        .assign((r) => ({ last3_s: r.duration_s.mean().roll({ rows: 3, by: "workflow", minPeriods: 3 }) }))
        .select("workflow", "created_at", "id", "duration_s", "last3_s")
        .sortBy("workflow", "created_at", "id"),
  },

  {
    id: "slowest-runs",
    asks: "What were each workflow's three slowest runs (with ties sharing a rank)?",
    frame: () =>
      completedRuns()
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
      completedRuns()
        .assign((r) => ({ delta_s: r.duration_s.diff() }))
        .latestBy({ key: "workflow", orderBy: ["created_at", "id"] })
        .select("workflow", "id", "created_at", "conclusion", "duration_s", "delta_s")
        .sortBy("workflow"),
  },

  {
    id: "throughput",
    asks: "How many issues close each week?",
    frame: () => sdb.chdf.issues.summarize({ where: { state: "closed" }, every: "1w", on: "closed_at", tz: "UTC", measures: ["closed"] }),
  },
  {
    id: "ci-week",
    asks: "How has CI behaved over the last seven days?",
    // Resolves `last: "7d"` against the table's `eventTime` role (`created_at`, §8.5).
    frame: () => sdb.chdf.runs.summarize({ where: { status: "completed" }, last: "7d", by: "conclusion", measures: ["runs"] }),
  },
  {
    id: "ci-hours",
    asks: "At which hour of the day, in UTC, do CI runs start, and how many of them fail?",
    frame: () => sdb.chdf.runs.summarize({ where: { status: "completed" }, by: "hour", measures: ["runs", "failed"] }),
  },
  {
    id: "ci-trend",
    asks: "For each workflow run, what is the trailing 7-day mean duration and percent change from the previous run?",
    frame: () =>
      completedRuns()
        .assign((r) => ({
          week_mean_s: r.duration_s.mean().roll({ window: "7d", on: "created_at", by: "workflow" }),
          change: r.duration_s.pctChange(1, { by: "workflow", orderBy: ["created_at", "id"] }),
        }))
        .select("id", "workflow", "created_at", "duration_s", "week_mean_s", "change")
        .sortBy("workflow", "created_at", "id"),
  },
  {
    id: "spec-pulls",
    asks: "How many merged pull requests have titles starting with 'spec:', and how long were they open?",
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
      completedRuns()
        .assign((r) => ({ mean_s: r.duration_s.mean().over({ by: "workflow" }) }))
        .filter(where`duration_s > mean_s * 2`)
        .select("workflow", "created_at", "duration_s"),
  },
  {
    id: "opened-weeks",
    asks: "How many issues were opened per week (grouped by Monday start date)?",
    // Uses a ClickHouse function validated against the catalog's function list with an explicit return type (spec §5.5).
    frame: () => sdb.chdf.issues.summarize({ by: "week", measures: ["opened"] }),
  },
  {
    id: "open-work",
    asks: "What work is open right now across both issues and pull requests, newest first?",
    frame: () =>
      issues
        .filter((r) => r.state.is.open)
        .select((r) => ({ kind: lit("issue", t.String), ref: lit("#", t.String).str.concat(r.number.cast(t.String)), number: r.number, title: r.title, created_at: r.created_at }))
        .union(
          pulls
            .filter((r) => r.state.is.open)
            .select((r) => ({ created_at: r.created_at, title: r.title, number: r.number, ref: lit("#", t.String).str.concat(r.number.cast(t.String)), kind: lit("pull", t.String) })),
        )
        .sortBy({ by: "created_at", dir: "desc" }, "kind", "number"),
  },
  {
    id: "merge-ci",
    asks: "For each merged pull request, what was the latest CI run within a day before it merged, and did it pass?",
    frame: () =>
      pulls
        .filter((r) => r.state.is.merged)
        .asofJoin(completedRuns(), {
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
      completedRuns()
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
      issuesWithStatus()
        .filter({ state: "open" }, (r) => r.milestone.ne(""))
        .select({ issue: "number", title: "title", status: "status" })
        .join(
          pullsWithCi()
            .filter({ state: "open" }, (r) => r.closes.notNull())
            .select({ issue: "closes", pull: "number", ci: "ci" }),
          { on: "issue", how: "full" },
        )
        .sortBy("issue", "pull"),
  },
  {
    id: "ci-hindsight",
    asks: "For each workflow run, how did its trailing 3-run mean compare to the next run's duration in hindsight?",
    frame: () =>
      completedRuns()
        .assign((r) => ({
          prev3_mean_s: r.duration_s.mean().roll({ rows: 3, by: "workflow", orderBy: ["created_at", "id"] }),
          next_duration_s: r.duration_s.shift(-1, { by: "workflow", orderBy: ["created_at", "id"] }),
        }))
        .assign((r) => ({
          hindsight_delta_s: r.next_duration_s.sub(r.duration_s),
        }))
        .select("id", "workflow", "created_at", "duration_s", "prev3_mean_s", "next_duration_s", "hindsight_delta_s")
        .sortBy("workflow", "created_at", "id")
        .expect(law.causal({ allowLookahead: ["next_duration_s", "hindsight_delta_s"] })),
  },
  {
    id: "bitemporal-pr-ci-audit",
    asks: "For pull requests updated by the query cutoff, what was the latest completed CI run before both the PR's update and record timestamps?",
    // Exercises filter-before-withRoles(), temporal cast unwrapping, and dual-clock backward asofJoin preservation (#525, decision 0167).
    frame: () =>
      pulls
        .filter((r) => [r.updated_at.cast(t.Nullable(t.DateTime64(3, "UTC"))).le(now())])
        .withRoles({ eventTime: "updated_at", knownAt: { column: "updated_at" }, recordedAt: { column: "updated_at" } })
        .latestBy({ key: "number", orderBy: ["updated_at", "number"] })
        .asofJoin(
          runs
            .filter({ status: "completed" })
            .withRoles({ eventTime: "created_at", knownAt: { column: "created_at" }, recordedAt: { column: "created_at" } }),
          {
            on: "head_sha",
            time: ["updated_at", "created_at"],
            recordedAt: ["updated_at", "created_at"],
            tieBreak: "id",
            suffix: "_run",
          },
        )
        .expect(law.causal())
        .select("number", "state", "created_at", "updated_at", "id", "workflow", "conclusion")
        .sortBy("number"),
  },
  {
    id: "ci-daily-rollup",
    asks: "Across the daily CI rollup table, how many runs and total seconds has each workflow logged, and what was its slowest run?",
    // Reads SimpleAggregateFunction(sum, UInt64) and SimpleAggregateFunction(max, UInt32) columns through a catalog frame (#131, decision 0110).
    frame: () =>
      run_daily
        .groupBy("workflow")
        .agg((r) => ({
          runs: r.runs.sum(),
          total_s: r.total_duration_s.sum(),
          mean_s: r.total_duration_s.sum().div(r.runs.sum()).round(2),
          slowest_s: r.slowest_s.max(),
        }))
        .sortBy("workflow"),
  },
  {
    id: "search-issues",
    asks: "Which open issues match an optional title substring or SQL LIKE pattern?",
    // Exercises parameterized str.contains and str.like with optional parameters behind S26 presence flags (#155, decision 0110).
    frame: () =>
      issuesWithStatus()
        .filter({ state: "open" }, (r) => [r.title.str.contains(param.optional("q")), r.title.str.like(param.optional("pat"))])
        .select("number", "title", "milestone", "status")
        .sortBy("number"),
  },
  {
    id: "pull-issue-labels",
    asks: "For each open pull request, what issue title does it close (looked up via dictionary)?",
    // Exercises typed core dictGet AST node with Nullable(UInt32) -> UInt64 widening and orNull guard (O-20, decision 0111).
    frame: () =>
      pulls
        .filter({ state: "open" })
        .assign((r) => ({
          issue_title: dictGet("chdf.issue_labels", "title", r.closes, { orNull: true }),
        }))
        .select("number", "title", "closes", "issue_title")
        .sortBy("number"),
  },
  {
    id: "ci-rollup-measures",
    asks: "What is each workflow's rolled-up total CI duration (via role-driven rollup() and .tap() inspection)?",
    // Exercises rollup() on declared additive measure `duration_s` and pure .tap() inspection (#420, decision 0133).
    frame: () =>
      completedRuns()
        .tap((f) => {
          f.info();
        })
        .pipe(rollup({ by: "workflow", orderBy: "workflow" })),
  },
  {
    id: "ci-request",
    asks: "How many completed CI runs and failures does each workflow have via a validated analytical request?",
    // Exercises validateRequest() + fromRequest() against the declarative semantic model (#420).
    frame: () => {
      const req = validateRequest(semantic, {
        from: "chdf.runs",
        measures: ["runs", "failed", "mean_s"],
        by: ["workflow"],
        where: [{ col: "status", op: "eq", value: "completed" }],
        orderBy: [{ by: "workflow", dir: "asc" }],
      });
      return fromRequest(semantic, req);
    },
  },
  {
    id: "pulls-latest-ci",
    asks: "Across merged pull requests, which CI workflow ran most recently before merge (via declared asof model relation)?",
    // Exercises declarative `asof` semantic model relation (`pulls.latest_run -> runs`, #420, decision 0131).
    frame: () =>
      sdb.chdf.pulls.summarize({
        where: [{ state: "merged" }, (r) => r.merged_at.notNull()],
        by: "latest_run.workflow",
        measures: ["merged"],
      }),
  },
  {
    id: "ci-final-parametric",
    asks: "Across the FINAL daily rollup table, which top 2 workflows appear and what are their 50th/90th duration percentiles?",
    // Exercises Wave B3 closures: scan.final() (FINAL), parametric aggFn.topK.with(2) / aggFn.quantiles.with(0.5, 0.9), and lit(null, t.String) (decision 0136).
    frame: () =>
      run_daily
        .final()
        .agg((r) => ({
          top_workflows: aggFn.topK.with(2)(r.workflow).as(t.Array(t.String)),
          duration_pcts: aggFn.quantiles.with(0.5, 0.9)(r.slowest_s).as(t.Array(t.Float64)),
        }))
        .assign(() => ({
          note: lit(null, t.String).fillNull("final-rollup"),
        })),
  },
  {
    id: "ci-policy-totals",
    asks: "Under a governed request policy (requiredFilters + maxGroupBy), which non-nightly workflows have at least one run matching 'ci' or 'gate' (with a grand-total row)?",
    // Exercises Wave C1 Semantic Layer v2: requiredFilters RLS, maxGroupBy, nested or/notIn/icontains, having, and ratio-safe totals (decision 0137, #421).
    frame: () => {
      const policy = {
        allowTables: ["chdf.runs"],
        allowMeasures: ["runs", "failed", "fail_rate"],
        allowFilterDimensions: ["workflow", "conclusion"],
        allowGroupDimensions: ["workflow"],
        requiredFilters: [{ col: "status", op: "eq" as const, value: "completed" }],
        maxGroupBy: 2,
        maxWhereClauses: 5,
        maxLimit: 20,
      };
      const req = validateRequest(
        semantic,
        {
          from: "chdf.runs",
          by: ["workflow"],
          measures: ["runs", "failed", "fail_rate"],
          where: [
            { col: "workflow", op: "notIn", values: ["nightly"] },
            { or: [{ col: "workflow", op: "icontains", value: "ci" }, { col: "workflow", op: "icontains", value: "gate" }] },
          ],
          having: [{ col: "runs", op: "gte", value: 1 }],
          orderBy: [{ by: "runs", dir: "desc" }, "workflow"],
          totals: true,
        },
        policy,
      );
      return fromRequest(semantic, req, policy);
    },
  },
  {
    id: "top-labels-by-state",
    asks: "Across issues carrying a `kind:` label, what are the top 2 most common distinct labels per issue state?",
    // Exercises Wave C3 compiler idioms: arr.exists(), arr.distinct(), explode() (ARRAY JOIN), and auto-staged window-in-filter (QUALIFY, decision 0139, #423).
    frame: () =>
      issues
        .filter((r) => r.labels.arr.exists((lbl) => lbl.str.startsWith("kind:")))
        .assign((r) => ({ distinct_labels: r.labels.arr.distinct() }))
        .explode("distinct_labels", { as: "label" })
        .groupBy(["state", "label"])
        .agg(() => ({ issues: count() }))
        .filter((r) => rowNumber({ orderBy: [desc("issues"), "label"] }).over({ by: r.state }).le(2))
        .sortBy("state", desc("issues"), "label"),
  },
  {
    id: "ci-workflow-retention",
    asks: "For completed CI runs, what share of daily workflow cohorts run again on days 1..3 (role-defaulted eventTime + entityKeys)?",
    // Exercises analytics.retention() with role-defaulted eventTime (`created_at`) and entityKeys (`workflow`) (#459).
    frame: () => completedRuns().pipe(analytics.retention({ every: "1d", periods: 3 })),
  },
  {
    id: "ci-event-abtest",
    asks: "How does the share of completed CI runs over 60s differ by trigger event relative to pull_request runs?",
    // Exercises analytics.abTest() two-proportion z-test mode and static AbTestSchema projection over completed runs (#459).
    frame: () =>
      completedRuns()
        .assign((r) => ({ slow: r.duration_s.gt(60) }))
        .pipe(analytics.abTest({ variant: "event", control: "pull_request", converted: "slow" }))
        .select((r) => ({
          event: r.event,
          n: r.n,
          conversions: r.conversions,
          rate: r.rate.round(4),
          lift: r.lift.round(4),
          p_value: r.p_value.round(6),
          significant: r.significant,
        })),
  },
  {
    id: "ci-duration-moments",
    asks: "Per workflow, what are completed run counts plus single-pass skewness and excess kurtosis of run duration?",
    // Exercises qf.skewness() and qf.kurtosis() domain statistical aggregates (#459).
    frame: () =>
      completedRuns()
        .groupBy("workflow")
        .agg((r) => ({
          runs: count(),
          skewness: qf.skewness({ returns: r.duration_s }),
          kurtosis: qf.kurtosis({ returns: r.duration_s }),
        }))
        .sortBy("workflow"),
  },
  {
    id: "issue-triage-extract",
    asks: "For open issues, what cleaned title tag, word count, creation quarter/week/day, formatted close date, and coalesced timestamp do they have?",
    // Exercises str.* (trim, replace, replaceRegex, split, extract, position, padLeft), dt.* (quarter, week, dayOfWeek, format), and coalesce (#459).
    frame: () =>
      issues
        .filter((r) => r.state.is.open)
        .select((r) => ({
          issue_code: r.number.cast(t.String).str.padLeft(4, "0"),
          tag: r.title.str.trim().str.extract("^([A-Za-z0-9_-]+):"),
          clean_title: r.title.str.trim().str.replace(":", " -"),
          norm_title: r.title.str.upper().str.replaceRegex("[^A-Z0-9]", ""),
          words: r.title.str.trim().str.split(" ").arr.len(),
          colon_pos: r.title.str.position(":"),
          quarter: r.created_at.dt.quarter(),
          iso_week: r.created_at.dt.week(),
          dow: r.created_at.dt.dayOfWeek(),
          created_day: r.created_at.dt.format("%Y-%m-%d"),
          resolved_at: coalesce(r.closed_at, r.updated_at),
        }))
        .sortBy("issue_code"),
  },
  {
    id: "ci-duration-percentiles",
    asks: "Per completed CI run, what workflow quartile, percentile rank, cumulative distribution, second-fastest duration, and bounded log2 bucket does it fall in?",
    // Exercises window() reusable spec with ntile, percentRank, cumeDist, nthValue, greatest, least, floor, ceil, sign, log2 (#459, #571).
    frame: () => {
      const byWorkflow = window({ by: "workflow", orderBy: ["duration_s", "created_at", "id"] });
      return completedRuns()
        .select((r) => ({
          id: r.id,
          workflow: r.workflow,
          duration_s: r.duration_s,
          quartile: byWorkflow.ntile(4),
          pct_rank: byWorkflow.percentRank().round(4),
          cum_dist: byWorkflow.cumeDist().round(4),
          second_fastest: byWorkflow.nthValue(r.duration_s, 2),
          log2_ceil: r.duration_s.greatest(1).least(4096).log2().ceil(),
          log2_floor: r.duration_s.greatest(1).log2().floor(),
          has_duration: r.duration_s.sign(),
        }))
        .sortBy("workflow", "id");
    },
  },
  {
    id: "open-pull-head-runs",
    asks: "For open pull requests, how many completed CI runs match each PR head SHA (using identifier numbering schemes)?",
    // Exercises identifier numbering schemes (#496): matching `git_sha` keys pass cleanly with zero A-SCHEME-MISMATCH while distinct `github_pr_number` and `github_run_id` schemes stay tracked.
    frame: () =>
      pulls
        .filter((r) => r.state.is.open)
        .withRoles({ identifiers: [["number", { scheme: "github_pr_number" }], ["head_sha", { scheme: "git_sha" }]] })
        .join(
          completedRuns().withRoles({ identifiers: [["id", { scheme: "github_run_id" }], ["head_sha", { scheme: "git_sha" }]] }),
          { on: "head_sha", expect: "1:m" },
        )
        .groupBy(["number", "head_sha"])
        .agg({ runs: count() })
        .sortBy("number"),
  },
  {
    id: "above-mean-ci-runs",
    asks: "Which completed CI runs lasted longer than the overall mean completed run duration?",
    // Exercises uncorrelated scalar subquery() in filter() (#495).
    frame: () =>
      completedRuns()
        .filter((r) => r.duration_s.gt(subquery(completedRuns().agg((c) => ({ avg_s: c.duration_s.mean() })))))
        .select("id", "workflow", "event", "duration_s")
        .sortBy(desc("duration_s"), "id"),
  },
  {
    id: "issue-calendar-hygiene",
    asks: "Per open issue, what are the month-end close date, quarter start, month-end flag, and prior-month / 35-day lookback windows?",
    // Exercises lastDayOfMonth, isEndOfMonth, addMonths, addDays, startOfQuarter on timestamps and dates (#510).
    frame: () =>
      issues
        .filter((r) => r.state.is.open)
        .select((r) => ({
          number: r.number,
          created_month_end: r.created_at.lastDayOfMonth(),
          created_is_eom: r.created_at.isEndOfMonth(),
          created_quarter_start: r.created_at.startOfQuarter(),
          prev_month_at: r.created_at.addMonths(-1),
          lookback_35d_date: r.created_at.lastDayOfMonth().addDays(-35),
          next_quarter_end: r.created_at.startOfQuarter().addMonths(3).addDays(-1),
          date_is_eom: r.created_at.lastDayOfMonth().isEndOfMonth(),
          date_soq: r.created_at.lastDayOfMonth().startOfQuarter(),
        }))
        .sortBy("number"),
  },
  {
    id: "pr-ci-point-in-time",
    asks: "For each pull request, what was its latest CI run recorded by the pull request's updated timestamp (bitemporal audit)?",
    // Exercises dual-clock bitemporal support (#512): Roles.recordedAt, asofJoin({ recordedAt }), and verified law.causal().
    frame: () =>
      pulls
        .withRoles({ eventTime: "updated_at", knownAt: { column: "updated_at" }, recordedAt: { column: "updated_at" } })
        .asofJoin(
          completedRuns().withRoles({ eventTime: "created_at", knownAt: { column: "created_at" }, recordedAt: { column: "created_at" } }),
          {
            on: "head_sha",
            time: ["updated_at", "created_at"],
            tieBreak: "id",
            recordedAt: { left: "updated_at", right: "created_at", allowExact: true },
            how: "left",
            suffix: "_run",
          },
        )
        .expect(law.causal())
        .select("number", "state", "created_at", "updated_at", "id", "workflow", "conclusion")
        .sortBy("number"),
  },
  {
    id: "bounded-ci-workflows",
    asks: "Which completed CI runs satisfy bounded duration and valid SHA format, joined with pull requests via concordance?",
    // Exercises col.matches(), law.between() and law.matches() proved statically by filter(), and Roles.concordance (#513).
    frame: () =>
      completedRuns()
        .withRoles({ identifiers: [["head_sha", { scheme: "git_sha" }]] })
        .filter((r) => r.duration_s.ge(0).and(r.duration_s.le(86_400)).and(r.head_sha.matches("^[0-9a-f]{7,40}$")))
        .expect(law.between("duration_s", 0, 86_400))
        .expect(law.matches("head_sha", "^[0-9a-f]{7,40}$"))
        .join(pulls.withRoles({ concordance: true }).select("number", "head_sha"), { on: "head_sha", expect: "m:1" })
        .select("id", "number", "workflow", "head_sha", "duration_s")
        .sortBy("id"),
  },
  {
    id: "workflow-latest-outcome",
    asks: "Per workflow, what are its latest conclusion, latest non-zero duration, earliest successful duration, and preferred push run ID in one scan?",
    // Exercises typed argMax/argMin with .where() and priority-tuple tie-breaking (#511).
    frame: () =>
      completedRuns()
        .groupBy("workflow")
        .agg((r) => ({
          latest_conclusion: r.conclusion.argMax([r.created_at, r.id]),
          latest_nonzero_s: r.duration_s.argMax([r.created_at, r.id]).where(r.duration_s.gt(0)),
          preferred_run_id: r.id.argMax([r.event.eq("push"), r.created_at, r.id]),
          earliest_success_s: r.duration_s.argMin(r.id).where(r.conclusion.eq("success")),
        }))
        .sortBy("workflow"),
  },
  {
    id: "issue-calendar-cadence-and-casts",
    asks: "Per open issue, what are its calendar week/month/year starts, quarter/year ends, zoned shifted dates, calendar month/quarter/year diffs, and safe Date32/DateTime64 casts?",
    // Exercises startOfWeek, startOfMonth, startOfYear, endOfQuarter, endOfYear, addYears, addWeeks, { tz } on addMonths/addDays, calendar dt.diff, and safe temporal casts (#529).
    frame: () =>
      issues
        .filter((r) => r.state.is.open)
        .select((r) => ({
          number: r.number,
          created_week_start: r.created_at.startOfWeek(),
          created_month_start: r.created_at.startOfMonth(),
          created_year_start: r.created_at.startOfYear(),
          created_quarter_end: r.created_at.endOfQuarter(),
          created_year_end: r.created_at.endOfYear(),
          ny_next_month_at: r.created_at.addMonths(1, { tz: "America/New_York" }),
          ny_prev_day_at: r.created_at.addDays(-1, { tz: "America/New_York" }),
          next_year_date: r.created_at.startOfYear().addYears(1),
          two_weeks_later: r.created_at.startOfWeek().addWeeks(2),
          open_months: now().dt.diff(r.created_at, "mo"),
          update_lag_quarters: r.updated_at.dt.diff(r.created_at, "q"),
          created_date32: r.created_at.cast(t.Date32),
          created_ms: r.created_at.cast(t.DateTime64(3, "UTC")),
          month_end_ts: r.created_at.endOfYear().cast(t.DateTime64(3, "UTC")),
        }))
        .sortBy("number"),
  },
  {
    id: "workflow-unbranded-sha-audit",
    asks: "Which completed workflow runs match a pull request head SHA after explicitly clearing the SHA scheme via .unbrand(), filtered by quarter-aligned dates?",
    // Exercises explicit .unbrand() scheme erasure and monotonic startOfQuarter/plus pruning (#530).
    frame: () =>
      completedRuns()
        .filter((r) =>
          r.created_at
            .startOfQuarter()
            .ge(lit("2026-01-01", t.Date32))
            .and(r.created_at.plus("1d").gt("2026-01-01T00:00:00Z")),
        )
        .withRoles({ identifiers: [["head_sha", { scheme: "git_sha" }]] })
        .assign((r) => ({ head_sha_raw: r.head_sha.unbrand() }))
        .join(pulls.select("number", "head_sha"), { on: { head_sha_raw: "head_sha" }, expect: "m:1" })
        .select("id", "number", "workflow", "head_sha_raw", "created_at")
        .sortBy("id"),
  },
  {
    id: "workflow-collection-and-subquery-summary",
    asks: "For workflows seen on successful runs or pull-request events, what are their collected conclusions, unique events, concatenated event summary, arbitrary sample run id, and mean duration delta vs the overall mean?",
    // Exercises groupArray, groupUniqArray, stringAgg, any, anyLast, scalar subquery() in agg(), and col.isIn(frame) (#531).
    frame: () => {
      const globalMean = completedRuns().agg((c) => ({ avg_s: c.duration_s.mean() }));
      const activeWorkflows = completedRuns().filter((c) => c.conclusion.eq("success")).select("workflow");
      return completedRuns()
        .filter((r) => r.workflow.isIn(activeWorkflows).or(r.event.eq("pull_request")))
        .groupBy("workflow")
        .agg((r) => ({
          conclusions: r.conclusion.groupArray(),
          uniq_events: r.event.groupUniqArray(),
          events_csv: r.event.stringAgg(",").distinct(),
          sample_id: r.id.any(),
          sample_last_id: r.id.anyLast(),
          delta_vs_global_s: r.duration_s.mean().sub(subquery(globalMean)),
        }))
        .sortBy("workflow");
    },
  },
  {
    id: "issue-pull-work-stream",
    asks: "Across open issues (with labels) and their latest open pull request, plus a unified work-item stream and newest completed run per workflow, what is active?",
    // Exercises non-scalar outer join (issues.labels Array(LowCardinality(String))), schema-widening unionByName(), dedup(), and qualify() (#533, decision 0178).
    frame: () => {
      const latestPrPerIssue = pulls
        .filter({ state: "open" }, (r) => r.closes.notNull())
        .sortBy(desc("updated_at"), desc("number"))
        .dedup("closes");
      const issuesWithLabels = issues.select("number", "title", "labels");
      const prRows = latestPrPerIssue
        .leftJoin(issuesWithLabels, { on: { closes: "number" } })
        .select((r) => ({ number: r.number, title: r.title, labels: r.labels, closes: r.closes }));
      const latestRun = completedRuns()
        .qualify((r) => rowNumber({ orderBy: [desc("created_at"), desc("id")] }).over({ by: r.workflow }).eq(1))
        .select((r) => ({ number: r.id, title: r.workflow }));
      return prRows
        .unionByName(
          issues.filter({ state: "open" }).select("title", "number", "labels"),
          latestRun,
        )
        .sortBy("number", "title");
    },
  },
  {
    id: "issue-ergonomics-profile",
    asks: "For open issues with valid non-null closing PRs or positive issue numbers, how do their labels, clamped age, mapped state labels, and cleaned titles look?",
    // Exercises nullIf, clamp, mapValues, between options, str.ilike/extractAll/replaceOne, arr.join/reverse/slice/indexOf/min/max/sort(desc),
    // dropMatching, renameWith, and filter-proved law.notNull / law.in / one-sided law.between (#539, decision 0179).
    frame: () =>
      issues
        .filter((r) => [
          r.state.isIn(["open", "closed"]),
          r.number.between(0, 100_000, { minExclusive: true, maxExclusive: true }),
          r.title.str.ilike("%"),
        ])
        .expect(law.in("state", ["open", "closed"]))
        .expect(law.between("number", { min: 0, minExclusive: true }))
        .assign((r) => ({
          tmp_raw_title: r.title.str.replaceOne("#", "issue-"),
          hash_refs: r.title.str.extractAll("#([0-9]+)"),
          state_label: r.state.mapValues({ open: "Active", closed: "Done" }, "Other"),
          labels_desc_csv: r.labels.arr.sort({ dir: "desc" }).arr.slice(1, 3).arr.join(", "),
          labels_rev_first: r.labels.arr.reverse().arr.min(),
          labels_max: r.labels.arr.max(),
          doing_pos: r.labels.arr.indexOf("doing"),
          clamped_num: r.number.cast(t.Float64).clamp(1, 1000),
          inv_num: lit(1, t.Float64).div(r.number.nullIf(0)),
        }))
        .dropMatching(/^tmp_/)
        .select("number", "state_label", "labels_desc_csv", "labels_rev_first", "labels_max", "doing_pos", "clamped_num", "inv_num", "hash_refs")
        .renameWith({ prefix: "iss_", match: /^(state_label|clamped_num)$/ })
        .sortBy("number"),
  },
  {
    id: "workflow-sortkey-formula-audit",
    asks: "Per workflow on commits tied to closing PRs, what is the preferred conclusion (push first, newest run, highest id), fastest success id, filtered counts, distinct duration sum, formula tier, and workflow rank?",
    // Exercises sort-key argMax/argMin, formula parity (if, when, in, between, .where(), .distinct(), rowNumber), and filter-proved law.notNull (#539, decision 0179).
    frame: () =>
      completedRuns()
        .semiJoin(pulls.filter((r) => r.closes.notNull()).expect(law.notNull("closes")).select("head_sha"), { on: "head_sha" })
        .filter(where`duration_s between 0 and 86400 and conclusion in ('success', 'failure', 'cancelled')`)
        .groupBy("workflow")
        .agg((r) => ({
          preferred_conclusion: r.conclusion.argMax(r.event.eq("push").desc(), r.created_at.desc(), r.id.desc()),
          fastest_success_id: r.id.argMin(r.duration_s.asc(), r.id.asc()).where(r.conclusion.eq("success")),
          ok_runs: expr`count().where(conclusion = 'success')`,
          distinct_dur: expr`sum(duration_s).distinct()`,
          tier: expr`when(sum(duration_s) > 600, 'heavy', sum(duration_s) > 60, 'medium', 'fast')`,
          has_fail: expr`if(count().where(conclusion = 'failure') > 0, 'yes', 'no')`,
        }))
        .assign({ rn: expr`rowNumber(workflow)`.over() })
        .sortBy("workflow"),
  },
  {
    id: "workflow-parity-ergonomics",
    asks: "Per workflow, how do semantic summary metrics, Agg-grain when() duration tiers, single-key daily resampled peaks vs the global slowest run, and latest push-matched pull runs with desc tie-breaking compare?",
    // Exercises Agg-grain when() with exact non-nullability, summarize(SemanticTable), single-key resample({ by }),
    // asofJoin({ tieBreak: desc("id") }), greatest/coalesce with subquery(), variadic unionByName(..., { allowMissing: false }),
    // and deferred formula chaining outside callbacks (#570, decision 0182).
    frame: () => {
      const globalPeak = completedRuns().agg((r) => ({ peak: r.duration_s.max() }));
      const semSummary = summarize(sdb.chdf.runs, {
        where: { status: "completed" },
        by: "workflow",
        measures: ["runs", "slowest_s"],
      });
      const dailyPeaks = completedRuns()
        .resample("1d", { on: "created_at", by: "workflow" })
        .agg((r) => ({
          peak_s: r.duration_s.max(),
          tier: when([[r.duration_s.max().gt(120), "slow"], [r.duration_s.max().gt(30), "moderate"]], "fast"),
        }))
        .groupBy("workflow")
        .agg((r) => ({
          peak_vs_global: greatest(r.peak_s.max(), subquery(globalPeak)),
          tier_label: when([[r.peak_s.max().gt(120), "slow"]], "ok"),
        }));
      const pushRuns = completedRuns().filter({ event: "push" }).select("workflow", "created_at", "id");
      const prRuns = completedRuns().filter({ event: "pull_request" }).select("workflow", "created_at", "id");
      const matched = prRuns
        .asofJoin(pushRuns, { on: "workflow", time: ["created_at", "created_at"], tieBreak: desc("id"), suffix: "_push" })
        .groupBy("workflow")
        .agg((r) => ({ matched_push_id: coalesce(r.id_push.max(), 0n) }));
      const combined = semSummary
        .leftJoin(dailyPeaks, { on: "workflow" })
        .leftJoin(matched, { on: "workflow" })
        .assign({ slowest_rounded: expr<TFloat>`slowest_s * 1.0`.round(1) })
        .select("workflow", "runs", "slowest_rounded", "tier_label", "peak_vs_global", "matched_push_id");
      const emptySame = combined.filter(() => lit(false, t.Bool));
      return combined.unionByName(emptySame, emptySame, { allowMissing: false }).sortBy("workflow");
    },
  },
  {
    id: "milestone-state-pivot-totals",
    asks: "For each milestone, how many issues are open vs closed, with a grand-total row?",
    // Exercises Enum-inferred pivot({ by, on, total }) and ratio-safe withTotals() (#569, decision 0188).
    frame: () =>
      issues
        .filter((r) => r.milestone.ne(""))
        .pivot({ by: "milestone", on: "state", total: true })
        .sortBy("milestone")
        .withTotals(),
  },
  {
    id: "workflow-composition-sugar",
    asks: "For completed workflow runs joined to closing PRs, what are the top 2 workflow-day buckets per workflow (with ties), plus daily totals via role-defaulted resample?",
    // Exercises dropNull + law.notNull proof, fillNull, cast, assignEach, mixed select, selectMatching,
    // variadic/mixed groupBy + Grouped.count, topN({ by, ties }), countBy, and role-defaulted resample.on (#569, decision 0188).
    frame: () => {
      const closingPrs = pulls
        .dropNull("closes")
        .expect(law.notNull("closes"))
        .fillNull({ merged_at: "2026-01-01T00:00:00Z" })
        .select("head_sha", "closes");
      const perDay = completedRuns()
        .semiJoin(closingPrs, { on: "head_sha" })
        .cast({ duration_s: t.Float64 })
        .assignEach(["duration_s"], (c) => c.round(1))
        .select("workflow", "created_at", { dur_s: "duration_s", dur_min: (r) => r.duration_s.div(60).round(2) })
        .groupBy("workflow", { day: (r) => r.created_at.dt.floor("1d") })
        .count("runs")
        .topN(2, [desc("runs"), "day"], { by: "workflow", ties: true });
      const workflowTotals = completedRuns().countBy("workflow", { as: "total_runs", sort: false });
      const dailyBuckets = completedRuns()
        .resample("1d", { by: "workflow" })
        .agg((r) => ({ daily_mean_s: r.duration_s.mean().round(2) }))
        .rename({ created_at: "day" });
      return perDay
        .leftJoin(workflowTotals, { on: "workflow" })
        .leftJoin(dailyBuckets, { on: ["workflow", "day"] })
        .selectMatching(/^(workflow|day|runs|total_runs|daily_mean_s)$/)
        .sortBy("workflow", desc("runs"), "day");
    },
  },
  {
    id: "roles-laws-ergonomics-audit",
    asks: "For completed workflow runs on PR commits, what are the total duration and run count per workflow using ergonomic roles, multi-law expect, dynamic law.in, tableRef shorthand, and Catalog.table(\"db.table\")?",
    // Exercises ergonomic withRoles (string duration, bare knownAt, record maps for measures/dimensions/identifiers),
    // variadic & array expect(), dynamic string[] in law.in(), tableRef("db.table", cols, { roles }),
    // and statically typed Catalog.table("db.table") (#577, decision 0191).
    frame: () => {
      const allowedStatuses: string[] = ["completed"];
      const prRefs = tableRef(
        "chdf.pulls",
        { number: t.UInt32, head_sha: t.String },
        { roles: { identifiers: { head_sha: "git_sha" } } },
      );
      return model
        .table("chdf.runs")
        .withRoles({
          eventTime: "created_at",
          knownAt: "created_at",
          lateness: "15m",
          measures: { duration_s: { kind: "additive", unit: "seconds" } },
          dimensions: { status: { values: ["completed", "in_progress", "queued"] } },
          identifiers: { head_sha: "git_sha" },
        })
        .filter((r) => r.status.is.completed)
        .expect(law.in("status", allowedStatuses), law.notNull("workflow"))
        .semiJoin(prRefs, { on: "head_sha" })
        .groupBy("workflow")
        .agg((r) => ({ runs: count(), total_s: r.duration_s.sum() }))
        .expect([law.unique("workflow"), law.notNull("runs")])
        .sortBy("workflow");
    },
  },
  {
    id: "semantic-dx-ergonomics",
    asks: "Across merged pull requests with closing issues and completed CI workflows, how do inline-inferred semantic models, relation drill-through select(), curried summarize(), and equality-map safeValidateRequest() align?",
    // Exercises ADR 0192 (#578): inline createModel() Sem inference, createModel(base, overlay) typed derived measures,
    // inline { expr, description } dimensions, constrained unique, SemanticTable.select() relation drill-through,
    // curried summarize() static schemas, model.toJsonSchema(), safeValidateRequest(), and where equality-map shorthand.
    frame: () => {
      const baseInline = createModel(
        { chdf: { pulls, issues } },
        {
          chdf: {
            issues: { unique: ["number"] },
            pulls: {
              unique: ["number"],
              dimensions: {
                title_len: { expr: (r) => r.title.str.len(), description: "Pull title character length" },
              },
              relations: {
                issue: { to: "chdf.issues", on: { closes: "number" }, expect: "m:1" },
              },
              measures: (r) => ({
                prs: count(),
                total_title_len: r.title.str.len().sum(),
              }),
            },
          },
        },
      );
      const extendedInline = createModel(baseInline, {
        chdf: {
          pulls: {
            measures: {
              mean_title_len: {
                kind: "derived",
                expr: (m) => m.total_title_len.cast(t.Float64).div(m.prs.cast(t.Float64)),
              },
            },
          },
        },
      });
      const schema = extendedInline.toJsonSchema({ table: "chdf.pulls" });
      const drilled = extendedInline.db.chdf.pulls
        .select("number", "state", "title_len", "issue.milestone")
        .filter((r) => [r.state.is.merged, r["issue.milestone"].notNull()]);
      const byMilestone = extendedInline.db.chdf.pulls
        .summarize({
          where: { state: "merged" },
          by: "issue.milestone",
          measures: ["prs", "mean_title_len"],
        })
        .select((r) => ({
          milestone: r["issue.milestone"].fillNull("none"),
          prs: r.prs,
          mean_title_len: r.mean_title_len.round(1),
        }));
      const drilledCounts = drilled
        .groupBy("issue.milestone")
        .agg((r) => ({ drilled_prs: count(), max_title_len: r.title_len.max() }))
        .select((r) => ({
          milestone: r["issue.milestone"].fillNull("none"),
          drilled_prs: r.drilled_prs,
          max_title_len: r.max_title_len,
        }));
      const curriedRuns = completedRuns()
        .pipe(summarize({ by: "workflow", measures: { runs: count() } }))
        .agg((r) => ({ total_runs: r.runs.sum() }));
      const parsed = safeValidateRequest(semantic, {
        from: "chdf.runs",
        where: { status: "completed", conclusion: ["success", "failure"] },
        by: ["workflow"],
        measures: ["runs"],
        orderBy: ["workflow"],
      });
      if (!parsed.ok) throw new Error(`unexpected validation failure: ${parsed.errors.map((e) => e.message).join("; ")}`);
      const reqRuns = fromRequest(semantic, parsed.value).agg({ decided_workflows: count() });
      return byMilestone
        .leftJoin(drilledCounts, { on: "milestone" })
        .assign({
          schema_params: lit(Object.keys(schema.parameters.properties ?? {}).length, t.UInt16),
          total_runs: subquery(curriedRuns.select("total_runs")),
          decided_workflows: subquery(reqRuns.select("decided_workflows")),
        })
        .sortBy("milestone");
    },
  },
  {
    id: "issue-expr-sugar-audit",
    asks: "For open or recent milestone issues not dropped, how do 3-arg when(), safe division, finiteness guards, tryCast, null-safe equality, all/any combinators, concat/concatWs, agoDate, str.icontains, arr.contains(expr), and temporal end-of-period/epoch accessors summarize them?",
    // Exercises 3-arg when() (Expr & Agg), divOrNull/divOrZero/rsub/rdiv, isFinite/isInfinite/finiteOrNull (Expr & Agg),
    // tryCast, notIn, eqNullSafe, all/any (with undefined skipped), concat/concatWs, agoDate, arr.contains(expr),
    // str.icontains, dt.toUnixTimestamp, endOfMonth/endOfWeek (and dt.* aliases), Enum-keyed mapValues, and widened fillNull (#574, decision 0184).
    frame: () =>
      issues
        .filter((r) =>
          all(
            any(r.state.eq("open"), r.created_at.endOfWeek().ge(agoDate("365d", { tz: "UTC" }))),
            r.kind.notIn(["experiment"]),
            undefined,
          ),
        )
        .assign((r) => ({
          tag_line: concat("#", r.number, ": ", r.title),
          meta_summary: concatWs(" | ", r.milestone.nullIf(""), r.assignee.nullIf(""), r.kind.nullIf("")),
          state_tag: r.state.mapValues({ open: "OPEN", closed: "CLOSED" }, "OTHER"),
          has_kind_label: r.labels.arr.contains(concat("kind:", r.kind)),
          mentions_ci: r.title.str.icontains("ci"),
          title_mentions_kind: r.title.str.icontains(r.kind),
          closed_matches_updated: r.closed_at.eqNullSafe(r.updated_at),
          parsed_num: r.title.str.extract("#([0-9]+)").nullIf("").tryCast(t.Int64),
          eom: r.created_at.dt.endOfMonth(),
          eow: r.created_at.dt.endOfWeek(),
          created_ms: r.created_at.dt.toUnixTimestamp("ms"),
          inv_num: r.number.rdiv(1),
          remaining_to_1000: r.number.rsub(1000),
          safe_ratio: r.number.divOrNull(r.number.sub(r.number)),
          zero_ratio: r.number.divOrZero(r.number.sub(r.number)),
          inv_finite: r.number.rdiv(1).isFinite(),
          inv_infinite: r.number.rdiv(1).isInfinite(),
          inv_clean: r.number.rdiv(1).finiteOrNull(),
          label_flag: when(r.labels.arr.len().gt(0), "labeled", "bare"),
          widened_num: r.title.str.extract("#([0-9]+)").nullIf("").tryCast(t.Int32).fillNull(r.number.cast(t.Int64)),
        }))
        .groupBy("state_tag")
        .agg((r) => ({
          n: count(),
          sample_tag: r.tag_line.min(),
          sample_meta: r.meta_summary.min(),
          kind_labeled: count().where(r.has_kind_label),
          kind_in_title: count().where(r.title_mentions_kind),
          same_ts: count().where(r.closed_matches_updated),
          max_parsed: r.parsed_num.max(),
          max_eom: r.eom.max(),
          max_eow: r.eow.max(),
          max_created_ms: r.created_ms.max(),
          min_remaining: r.remaining_to_1000.min(),
          max_safe_ratio: r.safe_ratio.max(),
          max_zero_ratio: r.zero_ratio.max(),
          finite_invs: count().where(r.inv_finite),
          infinite_invs: count().where(r.inv_infinite),
          max_widened: r.widened_num.max(),
          finite_max_inv: r.inv_clean.max().finiteOrNull(),
          max_inv_is_finite: r.inv_clean.max().isFinite(),
          safe_per_issue: r.number.sum().divOrNull(count()),
          zero_per_issue: r.number.sum().divOrZero(count().sub(count())),
          tier: when(count().gt(5), "large", "small"),
          labeled_count: count().where(r.label_flag.eq("labeled")),
          ci_mentions: count().where(r.mentions_ci),
        }))
        .sortBy("state_tag"),
  },
  {
    id: "workflow-window-join-ergonomics",
    asks: "Per workflow, how do lagged/leaded durations, single-call rank, role-defaulted mapped-key asofJoin push matches, crossJoin global totals, and fullJoin push-vs-PR run counts compare?",
    // Exercises window() reusable specs, single-call rankings ({ by, orderBy }), lag/lead with out-of-bounds default,
    // asofJoin mapped keys + role-defaulted tieBreak + inline select, crossJoin, and fullJoin + inline select (#571, decision 0189).
    frame: () => {
      const byWf = window({ by: "workflow", orderBy: ["created_at", "id"] });
      const seq = completedRuns()
        .assign((r) => ({
          wf_seq: byWf.rowNumber(),
          wf_mean_s: r.duration_s.mean().over(byWf).round(1),
          prev_dur_s: r.duration_s.lag(1, { ...byWf, default: 0 }),
          next_dur_s: r.duration_s.lead(1, { ...byWf, default: 0 }),
          dur_rank: rank({ by: "workflow", orderBy: [desc("duration_s"), "id"] }),
          dur_quartile: ntile(4, { by: "workflow", orderBy: ["duration_s", "created_at", "id"] }),
        }))
        .groupBy("workflow")
        .agg((r) => ({
          max_seq: r.wf_seq.max(),
          max_prev_s: r.prev_dur_s.max(),
          max_next_s: r.next_dur_s.max(),
          top_rank: r.dur_rank.min(),
          top_quartile: r.dur_quartile.max(),
        }));
      const pushRuns = completedRuns()
        .filter({ event: "push" })
        .select("workflow", "created_at", "id", "duration_s");
      const prRuns = completedRuns()
        .filter({ event: "pull_request" })
        .select({ wf: "workflow", created_at: "created_at", pr_id: "id" });
      const asofSummary = prRuns
        .asofJoin(pushRuns, {
          on: { wf: "workflow" },
          time: ["created_at", "created_at"],
          select: { prev_push_dur: "duration_s" },
        })
        .groupBy({ workflow: (r) => r.wf })
        .agg((r) => ({ matched_push_dur: coalesce(r.prev_push_dur.max(), 0) }));
      const pushCounts = completedRuns().filter({ event: "push" }).countBy("workflow", { as: "push_runs", sort: false });
      const prCounts = completedRuns().filter({ event: "pull_request" }).countBy("workflow", { as: "runs", sort: false });
      const eventMix = pushCounts.fullJoin(prCounts, { on: "workflow", select: { pr_runs: "runs" } });
      const globalTotals = completedRuns().agg({ global_runs: count() });
      return seq
        .leftJoin(asofSummary, { on: "workflow", select: ["matched_push_dur"] })
        .leftJoin(eventMix, { on: "workflow", select: ["push_runs", "pr_runs"] })
        .crossJoin(globalTotals, { select: ["global_runs"] })
        .sortBy("workflow");
    },
  },
  {
    id: "formula-sugar-windows",
    asks: "For the two slowest completed runs per workflow, what are their partition shares, cumulative/rolling durations, lags, and formula-formatted labels?",
    // Exercises #576 (decision 0187): is not null, [not] like/ilike, ??, not(...), abs/floordiv/divOrNull/divOrZero/isFinite,
    // cast/tryCast, concatWs, agoDate, endOfMonth/endOfWeek/dt.endOfMonth/dt.toUnixTimestamp, mapValues,
    // in-formula .over()/.cum()/.roll(), rowNumber(desc(...)).over(...) in qualify(where`...`), diff(), and TAny fluent chaining.
    frame: () =>
      completedRuns()
        .filter(where`not(workflow like 'status%') and (workflow ilike '%ci%' or workflow is not null)`)
        .assign({
          share: expr`divOrZero(duration_s, sum(duration_s).over(workflow))`.round(4),
          cum_s: expr`sum(duration_s).cum(by: workflow, orderBy: [created_at, id])`,
          roll3_s: expr`mean(duration_s).roll(3, created_at, id, by: workflow)`.round(2),
          delta_s: expr`diff(duration_s, 1, by: workflow, orderBy: [created_at, id]) ?? 0`,
          off_min_s: expr`abs(cast(duration_s, 'Int64') - 60)`,
          whole_min: expr`floordiv(duration_s, 60)`,
          label: expr`concatWs(' | ', workflow, mapValues(conclusion, ${{ success: "OK", failure: "FAIL" }}, 'OTHER'))`,
          eom: expr`dt.endOfMonth(created_at, 'UTC')`,
          eow: expr`endOfWeek(created_at, 'UTC')`,
          ts_s: expr`dt.toUnixTimestamp(created_at)`,
          is_recent: expr`endOfMonth(created_at, 'UTC') >= agoDate('365d', 'UTC')`,
          finite_share: expr`isFinite(divOrNull(duration_s, sum(duration_s).over(workflow)))`,
        })
        .qualify(where`rowNumber(desc(duration_s), created_at, id).over(workflow) <= 2`)
        .select("workflow", "id", "duration_s", "whole_min", "off_min_s", "share", "cum_s", "roll3_s", "delta_s", "label", "eom", "eow", "ts_s", "is_recent", "finite_share")
        .sortBy("workflow", desc("duration_s"), "id"),
  },
  {
    id: "workflow-wave4-analytics",
    asks: "Across workflows and trigger events (with hierarchical rollups), what are centered 3-run duration averages, multi-quantile distributions, top conclusions, and PR-to-success funnel depths?",
    // Exercises centered roll({ preceding, following }), quantiles(), topK(), windowFunnel(), and withRollup() (#580, decision 0193).
    frame: () =>
      completedRuns()
        .assign((r) => ({
          centered_s: r.duration_s.mean().roll({ preceding: 1, following: 1, by: "workflow", orderBy: ["created_at", "id"] }),
        }))
        .groupBy("workflow", "event")
        .withRollup()
        .agg((r) => ({
          runs: count(),
          dur_qs: r.duration_s.quantiles([0.5, 0.9]),
          top_conclusions: r.conclusion.topK(2),
          pr_to_pass: windowFunnel("24h", r.created_at, r.event.eq("pull_request"), r.conclusion.eq("success")),
          max_centered_s: r.centered_s.max().round(1),
        }))
        .sortBy("workflow", "event")
        .expect(law.causal({ allowLookahead: ["max_centered_s"] })),
  },
  {
    id: "workflow-cube-unpivot",
    asks: "Across every workflow and conclusion grouping set (with CUBE), what are the melted run-count and total-duration metrics?",
    // Exercises withCube() and unpivot() (#580, decision 0193).
    frame: () =>
      completedRuns()
        .groupBy("workflow", "conclusion")
        .withCube()
        .agg((r) => ({
          runs: count(),
          total_s: r.duration_s.sum(),
        }))
        .unpivot({ columns: ["runs", "total_s"], nameAs: "metric", valueAs: "val" })
        .sortBy("workflow", "conclusion", "metric"),
  },
  {
    id: "ci-pack-role-defaults",
    asks: "Per workflow, what are its role-defaulted daily OHLCV bar count and 95% duration CVaR tail summary alongside daily active workflow coverage?",
    // Exercises ADR 0190 (#573) & ADR 0220 (#628): direct-mode role-defaulted `ts.ohlcv` (omitted `on` -> `eventTime`), role-defaulted `qf.cvar` (omitted `by` -> `entityKeys`), and `analytics.dauMau` uniform `on` alias.
    frame: () => {
      const bars = ts.ohlcv(completedRuns(), { every: "1d", price: "duration_s", by: "workflow", orderBy: ["created_at", "id"] })
        .groupBy("workflow")
        .agg((r) => ({ bar_days: count(), max_close_s: r.close.max() }));
      // `workflow` group key is inherited statically & at runtime from `completedRuns()`'s `entityKeys` role (decisions 0190, 0233).
      const tail = qf.cvar(completedRuns(), { returns: "duration_s", confidence: 0.95 });
      const activeDays = analytics.dauMau(completedRuns(), { on: "created_at" })
        .agg({ active_days: count() });
      return bars
        .leftJoin(tail, { on: "workflow" })
        .crossJoin(activeDays, { select: ["active_days"] })
        .sortBy("workflow");
    },
  },
  {
    id: "ci-const-agg-and-when",
    asks: "Per workflow, what are the parameter-scaled total duration, recent-activity flags against ago()/now(), capped total via aggregate when(), and open-issue array/null/param/widened when() summaries?",
    // Exercises #611 (decision 0203): typed param()/ago()/now() beside aggregates, and when() with Array literals, null non-otherwise branches, untyped param(), and lossless numeric widening.
    frame: () => {
      const wf = completedRuns()
        .groupBy("workflow")
        .agg((r) => ({
          scaled_s: r.duration_s.sum().mul(param("scale", t.Float64)).round(2),
          capped_s: when([[r.duration_s.sum().gt(param("min_s", t.UInt64)), r.duration_s.sum()]], param("fallback_s", t.UInt64)),
          recent: r.created_at.max().gt(ago("30d")),
          before_now: r.created_at.max().lt(now()),
        }));
      const issueSummary = issues
        .select((r) => ({
          open_labels: when([[r.state.is.open, r.labels]], []),
          open_num: when(r.state.is.closed, null, r.number),
          bucket: when(r.state.is.open, param("open_tag"), "done"),
          widened_num: when(r.dropped, lit(0, t.UInt8), r.number),
        }))
        .agg((r) => ({
          open_issues: r.open_num.count(),
          labeled_open: count().where(r.open_labels.arr.len().gt(0)),
          open_bucket_rows: count().where(r.bucket.eq("active")),
          max_widened: r.widened_num.max(),
        }));
      return wf
        .crossJoin(issueSummary)
        .bind({ scale: 1.5, min_s: 100n, fallback_s: 0n, open_tag: "active" })
        .sortBy("workflow");
    },
  },
  {
    id: "blocked-package-date-pivot",
    asks: "For blocked package-only issues (matched via array filter and mapped-key join retaining right issue numbers), how many blockers does each have alongside CI runs pivoted by UTC Date objects?",
    // Exercises #613 (decision 0209): filter({ arrayCol: [...] }) exact array equality, mapped-key join({ on: { issue: "number" }, select: ["number", "title"] })
    // keeping explicitly requested right key columns, and pivot() with UTC midnight JS Date values on a Date column.
    frame: () => {
      const pkgOnly = issues.filter({ labels: ["kind:package"] });
      const blockedPkgs = needs
        .leftJoin(pkgOnly, { on: { issue: "number" }, select: ["number", "title"] })
        .filter((r) => r.number.notNull())
        .groupBy("number", "title")
        .agg({ blockers: count() });
      const dailyRuns = completedRuns()
        .assign((r) => ({ run_day: r.created_at.cast(t.Date32) }))
        .pivot({
          by: "workflow",
          on: "run_day",
          values: [new Date("2026-11-21T00:00:00Z"), new Date("2026-11-22T00:00:00Z")],
          total: true,
        })
        .filter((r) => r.workflow.eq("ci"))
        .drop("workflow");
      return blockedPkgs
        .crossJoin(dailyRuns)
        .sortBy("number");
    },
  },
  {
    id: "value-roundtrip-window-spec",
    asks: "Since a collected Table cutoff instant, what are the top two completed runs per workflow with reusable WindowSpec formula windows, lags, leads, and decimal scaling?",
    // Exercises #612 (decision 0206): round-tripping Table DateValue/InstantValue/DecimalValue into filter/bind/lit
    // and interpolating WindowSpec into expr``/where`` (.over, .cum, .roll, lag, lead, rowNumber).
    frame: () => {
      const seed = fromRows(
        [{ day: "2026-01-01", since: "2026-01-01T00:00:00Z", scale: "1.00" }],
        { columns: { day: t.Date, since: t.DateTime("UTC"), scale: t.Decimal(10, 2) } },
      ).first()!;
      const wWorkflow = window({ by: "workflow", orderBy: ["created_at", "id"] });
      const wRoll2 = window({ by: "workflow", rows: 2, orderBy: ["created_at", "id"], minPeriods: 1 });
      return completedRuns()
        .filter((r) => [r.created_at.ge(param("since")), r.created_at.startOfMonth().ge(seed.day)])
        .bind({ since: seed.since })
        .assign({
          wf_total_s: expr`sum(duration_s).over(${wWorkflow})`,
          cum_s: expr`sum(duration_s).cum(${wWorkflow})`,
          roll2_s: expr`mean(duration_s).roll(${wRoll2})`.round(2),
          prev_s: expr`lag(duration_s, 1, ${wWorkflow})`,
          next_s: expr`lead(duration_s, 1, ${wWorkflow})`,
          scaled_unit: lit(seed.scale, t.Decimal(10, 2)),
        })
        .qualify(where`rowNumber(${wWorkflow}) <= 2`)
        .select("workflow", "id", "duration_s", "wf_total_s", "cum_s", "roll2_s", "prev_s", "next_s", "scaled_unit")
        .sortBy("workflow", "id")
        .expect(law.causal({ allowLookahead: ["wf_total_s", "next_s"] }));
    },
  },
  {
    id: "formula-wave-parity",
    asks: "For completed CI runs in the 2026 range, what are each workflow's exact duration quantiles, top conclusions, widened total runtime, peak 3-run centered rolling averages, edge-defaulted lags, and null-safe conclusion match counts?",
    // Exercises #619 (decision 0211): quantiles, topK, eqNullSafe/<=>, inRange, widen, two-sided .roll(preceding, following),
    // positional default on lag/lead, dt.parse(type:, format:), and standalone role-deferred formulas.
    frame: () => {
      const wWorkflow = window({ by: "workflow", orderBy: ["created_at", "id"] });
      const enriched = completedRuns()
        .filter(where`inRange(created_at, '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z')`)
        .assign({
          centered_s: expr`round(mean(duration_s).roll(1, 1, ${wWorkflow}), 2)`,
          prev_s: expr`lag(duration_s, 1, 0, ${wWorkflow})`,
          same_conclusion: expr`conclusion <=> lag(conclusion, 1, ${wWorkflow})`,
          run_day_str: expr`dt.format(created_at, '%Y-%m-%d', 'UTC')`,
        })
        .assign({
          parsed_day: expr`dt.parse(run_day_str, type: 'Date32', format: '%Y-%m-%d')`,
        });
      return enriched
        .groupBy("workflow")
        .agg({
          qs_s: expr`quantiles(duration_s, [0.5, 0.9])`,
          top_conclusions: expr`topK(conclusion, 2)`,
          total_wide_s: expr`sum(widen(duration_s))`,
          max_centered_s: expr`max(centered_s)`,
          max_prev_s: expr`max(prev_s)`,
          same_concl_n: expr`count().where(same_conclusion)`,
          last_day: expr`last(parsed_day, created_at, id)`,
        })
        .expect(law.causal({ allowLookahead: ["max_centered_s"] }))
        .sortBy("workflow");
    },
  },
  {
    id: "workflow-asof-latest-dedup-sugar",
    asks: "For each workflow, what is the latest completed run via role-defaulted latestBy(), its nearest preceding push run via role-defaulted and single-string time asofJoin(), and the most recent run per (workflow, event) via variadic dedup with inline orderBy/tieBreak?",
    // Exercises #627 (decision 0218): role-defaulted latestBy() (entityKeys + [eventTime, tieBreakSeq]),
    // role-defaulted asofJoin({ on }) omitting both time and tieBreak, single-string time: "created_at",
    // and variadic dedup("workflow", "event", { orderBy, tieBreak }).
    frame: () => {
      const latestPerWf = completedRuns()
        .latestBy()
        .select("workflow", "created_at", { latest_id: "id", latest_dur: "duration_s" });
      const pushRuns = completedRuns().filter({ event: "push" });
      const withPrevPush = latestPerWf
        .asofJoin(pushRuns, { on: "workflow", select: { prev_push_dur: "duration_s" } })
        .asofJoin(pushRuns, { on: "workflow", time: "created_at", select: { prev_push_id: "id" } });
      const dedupByEvent = completedRuns()
        .dedup("workflow", "event", { orderBy: desc("created_at"), tieBreak: desc("id") })
        .groupBy("workflow")
        .agg((r) => ({ distinct_events: r.event.count(), max_event_dur: r.duration_s.max() }));
      return withPrevPush
        .leftJoin(dedupByEvent, { on: "workflow" })
        .select("workflow", "latest_id", "latest_dur", "prev_push_id", "prev_push_dur", "distinct_events", "max_event_dur")
        .sortBy("workflow");
    },
  },
  {
    id: "ergonomic-shift-local-scalar",
    asks: "Using a locally-computed baseline scalar, what are each workflow run's edge-parameterized prior duration, widened look-ahead duration, and formula-lagged prior duration?",
    // Exercises #629 (decision 0219): direct toLocal(rows, schema?), LocalFrame.scalar({ strict: true }) without undefined,
    // and shift/lag/lead with (n, w, { default }), { window: w, default }, untyped param(), and lossless numeric widening.
    frame: () => {
      const baselineS = toLocal(
        [{ label: "baseline", s: 0 }],
        { label: t.String, s: t.UInt32 },
      )
        .filter({ label: "baseline" })
        .select("s")
        .scalar({ strict: true });
      const wWorkflow = window({ by: "workflow", orderBy: ["created_at", "id"] });
      return completedRuns()
        .assign((r) => ({
          prev_param_s: r.duration_s.lag(1, wWorkflow, { default: param("edge_s") }),
          next_wide_s: r.duration_s.lead(1, { window: wWorkflow, default: lit(0n, t.Int64) }),
          prev_id_wide: r.duration_s.shift(1, wWorkflow, { default: r.id }),
          prev_formula_s: expr`lag(duration_s, 1, ${wWorkflow}, ${{ default: param("edge_s") }})`,
        }))
        .bind({ edge_s: baselineS })
        .select("workflow", "id", "duration_s", "prev_param_s", "next_wide_s", "prev_id_wide", "prev_formula_s")
        .sortBy("workflow", "id")
        .expect(law.causal({ allowLookahead: ["next_wide_s"] }));
    },
  },
  {
    id: "mv-kernels-and-composite-lit",
    asks: "Per workflow and UTC hour, what are the MV-synthesizable quantile/topK/array/stringAgg/any/anyLast/windowFunnel summaries alongside composite Map/Tuple/nested-Array literal lookups?",
    // Exercises #630 (decision 0221): expanded synthesizeMv() kernels + timezone/tuple partitionBy and constant Tuple/Map/nested Array lit().
    frame: () => {
      const rollupFrame = completedRuns()
        .resample("1h", { on: "created_at", by: ["workflow"] })
        .agg((r) => ({
          qs_s: r.duration_s.quantiles([0.5, 0.9]),
          top_conclusions: r.conclusion.topK(1),
          conclusions_all: r.conclusion.groupArray(),
          conclusions_uniq: r.conclusion.groupUniqArray(),
          status_agg: r.status.stringAgg(",").distinct(),
          any_status: r.status.any(),
          last_status: r.status.anyLast(),
          pr_to_pass: windowFunnel("24h", r.created_at, r.event.eq("pull_request"), r.conclusion.eq("success")),
        }));
      // Verify pure MV synthesis with all 8 newly supported kernels and timezone+tuple partitionBy (L10).
      synthesizeMv(rollupFrame, {
        database: "chdf",
        tableName: "runs_mv_630_tgt",
        viewName: "runs_mv_630",
        partitionBy: ["toYYYYMM(created_at, 'UTC')", "workflow"],
      });
      const weights = lit({ success: 1, failure: -1, cancelled: 0 }, t.Map(t.String, t.Int64));
      const sla = lit({ tier: "ci", target_s: 300 }, t.Tuple({ tier: t.String, target_s: t.Int64 }));
      const coreGroups = lit([["ci", "gates"], ["nightly"]], t.Array(t.Array(t.String)));
      return rollupFrame
        .assign((r) => ({
          conclusions_all: r.conclusions_all.arr.sort(),
          conclusions_uniq: r.conclusions_uniq.arr.sort(),
          top_weight: weights.at(r.top_conclusions.arr.at(1).fillNull("cancelled")),
          sla_tier: sla.tupleField("tier"),
          sla_target_s: sla.tupleField("target_s"),
          in_core_group: coreGroups.arr.flatten().arr.contains(r.workflow),
        }))
        .sortBy("workflow", "created_at");
    },
  },
  {
    id: "roles-advisor-semantic-ergonomics",
    asks: "Which recent merged pull requests with milestones survive a lossless temporal DateTime64 cast with clock roles intact via SemanticTable.select() options?",
    // Exercises #674 (decision 0226): SemanticTable.select({ where, orderBy, limit }), ModelDescription dtype/role metadata,
    // clean safeValidateRequest() diagnostics, and lossless temporal cast() clock-role preservation.
    frame: () => {
      const descModel = semantic.describe();
      const pullsMeta = descModel.tables.find((tb) => tb.table === "pulls");
      const createdDtype = pullsMeta?.columnMeta?.find((c) => c.name === "created_at")?.dtype?.kind;
      const safeBad = safeValidateRequest(semantic, { from: "chdf.pulls", bogus: true });
      if (createdDtype !== "datetime" || safeBad.ok) {
        throw new Error("Expected structured ModelDescription dtype and clean safeValidateRequest rejection.");
      }
      return sdb.chdf.pulls
        .select(
          { number: "number", milestone: "issue.milestone", created_at: "created_at" },
          {
            where: [{ state: "merged" }, (r) => r["issue.milestone"].notNull()],
            orderBy: [{ by: "created_at", dir: "desc" }, "number"],
            limit: 10,
          },
        )
        .withRoles({ eventTime: "created_at", tieBreakSeq: "number" })
        .cast({ created_at: t.DateTime64(3, "UTC") })
        .last("365d")
        .assign((r) => ({ milestone: r.milestone.fillNull("none") }))
        .sortBy({ by: "created_at", dir: "desc" }, "number");
    },
  },
  {
    id: "connect-local-table-ergonomics",
    asks: "Using a sliced local SLA table and nullable-safe latestBy() per closing issue, which issues' preferred pull requests have merged timestamps and completed CI runs exceeding the local SLA?",
    // Exercises #673 (decision 0225): validated fromRows(rows, { columns }), zero-copy Table.head()/Table.slice(),
    // LocalFrame.values() readAt propagation (L10-pure via { now }), LocalFrame.scalar({ strict: true }),
    // and latestBy({ orderBy: ["merged_at", "number"] }) preferring non-NULL merged_at over NULL by default.
    frame: () => {
      const slaTable = fromRows(
        [
          { workflow: "discard", sla_s: 9999 },
          { workflow: "ci", sla_s: 60 },
          { workflow: "nightly", sla_s: 300 },
          { workflow: "tail", sla_s: 1200 },
        ],
        { columns: { workflow: t.String, sla_s: t.UInt32 } },
      );
      const activeSla = slaTable.head(3).slice(1);
      const localSla = toLocal(activeSla, { now: "2026-10-01T00:00:00Z" });
      const wfSummary = localSla.values("workflow");
      const targetSlaS = localSla.sortBy("sla_s").limit(1).select("sla_s").scalar({ strict: true });
      const latestClosingPr = pulls
        .filter((r) => r.closes.notNull())
        .latestBy({ key: "closes", orderBy: ["merged_at", "number"] })
        .select({ issue: "closes", pr_number: "number", pr_state: "state", merged_at: "merged_at", head_sha: "head_sha" });
      return latestClosingPr
        .leftJoin(
          completedRuns()
            .groupBy("head_sha")
            .agg((r) => ({ max_dur_s: r.duration_s.max() })),
          { on: "head_sha" },
        )
        .assign((r) => ({
          over_sla: r.max_dur_s.fillNull(0).gt(param("sla_s")),
          sla_read_at: lit(wfSummary.readAt, t.String),
        }))
        .bind({ sla_s: targetSlaS })
        .select("issue", "pr_number", "pr_state", "merged_at", "max_dur_s", "over_sla", "sla_read_at")
        .sortBy("issue");
    },
  },
  {
    id: "dsl-expr-frame-ergonomics",
    asks: "Per completed CI run, what are its window-option duration diff/pctChange, typed-literal workflow membership, empty-frame nullable membership, and reconciled named/unnamed Tuple SLA status (alongside schemaless withTotals, expect-unwrapped final/sample, and inline insertInto params)?",
    // Exercises #672 (decision 0224): { window: w } on diff()/pctChange(), col.isIn([lit(...)]),
    // NULL-aligned isIn(emptyFrame), Tuple widening & named/unnamed reconciliation in when()/unionByName(),
    // schemaless tableRef().groupBy().agg().withTotals(), expect().final()/sample(), and insertInto({ params }).
    frame: () => {
      // Pure L10 compilation checks for schemaless withTotals(), expect()-unwrapped final()/sample(), and insertInto({ params }).
      tableRef("chdf", "runs").groupBy("workflow").agg({ n: count() }).withTotals().sql();
      runs.expect(law.notNull("id")).final().sql();
      runs.expect(law.notNull("id")).sample(0.5).sql();
      runs
        .filter((r) => r.workflow.eq(param("wf")))
        .select("id", "workflow")
        .insertInto({ database: "chdf", table: "runs_archive" }, { params: { wf: "ci" } });

      const wWf = window({ by: "workflow", orderBy: ["created_at", "id"], support: "perLeaf" });
      const emptyDur = issues.filter((r) => r.number.lt(0)).select((r) => ({ d: r.number.cast(t.Int64) }));
      const coreWf = completedRuns()
        .filter((r) => r.workflow.isIn([lit("ci", t.String), lit("dogfood", t.String)]))
        .select((r) => ({
          workflow: r.workflow,
          id: r.id,
          dur_diff: r.duration_s.diff(1, { window: wWf }),
          dur_pct: r.duration_s.pctChange(1, { window: wWf }),
          diff_in_empty: r.duration_s.diff(1, { window: wWf }).isIn(emptyDur),
          sla_tuple: when(
            r.duration_s.le(55),
            lit({ tier: "fast", weight: 1 }, t.Tuple({ tier: t.String, weight: t.Int32 })),
            lit([null, 0n], t.Tuple(t.Nullable(t.String), t.Int64)),
          ),
        }));
      const extraRow = runs
        .filter((r) => r.id.lt(0))
        .select((r) => ({
          workflow: r.workflow,
          id: r.id,
          dur_diff: lit(null, t.Nullable(t.Int64)),
          dur_pct: lit(null, t.Nullable(t.Float64)),
          diff_in_empty: lit(false, t.Nullable(t.Bool)),
          sla_tuple: lit({ tier: "other", weight: 2 }, t.Tuple({ tier: t.String, weight: t.Int32 })),
        }));
      return coreWf
        .unionByName(extraRow)
        .select((r) => ({
          workflow: r.workflow,
          id: r.id,
          dur_diff: r.dur_diff,
          dur_pct: r.dur_pct,
          diff_in_empty: r.diff_in_empty,
          sla_tier: r.sla_tuple.tupleAt(1),
          sla_weight: r.sla_tuple.tupleAt(2),
        }))
        .sortBy("workflow", "id");
    },
  },
  {
    id: "static-data-auto-hydration",
    asks: "Using auto-hydrated local SLA weights, literal-header CSV targets, and schema-validated Arrow bytes, which completed CI runs exceed their workflow target?",
    // Exercises #706 (decision 0231): inferred fromRows() (number/Array/union-optional),
    // object-array fromJson() without JSON round-trip, literal-header fromCsv(), and fromArrow(bytes, { columns }).
    frame: () => {
      const weights = fromRows([
        { workflow: "ci", weight: 1.5, tags: ["core"] },
        { workflow: "nightly", weight: 2.0, tags: ["matrix"], note: "slow" },
      ]);
      const targets = fromCsv("workflow,target_s\nci,60\nnightly,300");
      const targetsLocal = toLocal(targets).filter((r) => r.target_s.gt(0));
      const directJson = fromJson([{ workflow: "ci", target_s: 60 }]);
      const validatedArrow = fromArrow(directJson.toArrow(), {
        columns: { workflow: t.String, target_s: t.Int32 },
      });
      const ciTarget = validatedArrow.col("target_s").get(0);
      const weightedLocal = toLocal(weights)
        .assign((r) => ({ tag_count: r.tags.arr.len(), score: r.weight.mul(2) }))
        .collect();
      void weightedLocal;
      void targetsLocal;
      return completedRuns()
        .filter((r) => r.duration_s.gt(param("ci_target")))
        .bind({ ci_target: ciTarget })
        .select("id", "workflow", "duration_s")
        .sortBy("workflow", "id");
    },
  },
  {
    id: "schema-hydration-wave-b2",
    asks: "Which completed CI runs exist alongside offline DDL/Standard Schema hydration checks (fromDdl, fromStandardSchema, typesOf, moduleOf)?",
    frame: () => {
      // Pure L10 schema hydration checks (#707, decision 0232).
      const ddlSnap = fromDdl(`
        CREATE TABLE chdf.events_ddl (
          id UInt64,
          status Enum8('open' = 1, 'closed' = 2)
        ) ENGINE = MergeTree ORDER BY id;
        CREATE DICTIONARY chdf.status_dict (
          code UInt8,
          label String
        ) PRIMARY KEY code SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0);
      `);
      typesOf(ddlSnap, { typeName: "DogfoodHydrated" });
      moduleOf(ddlSnap, { typeName: "DogfoodHydrated" });
      fromStandardSchema("chdf", "issues_schema", {
        type: "object",
        properties: { id: { type: "integer" }, state: { enum: ["open", "closed"] } },
        required: ["id"],
      }).sql();
      return completedRuns().select("id", "workflow", "duration_s").sortBy("id").limit(5);
    },
  },
  {
    id: "mcp-semantic-tools-wave-d1",
    asks: "Which completed CI workflows are summarized alongside offline guardrailed MCP server tools, resources, and multi-provider LLM tool schemas (createMcpServer, toLlmTools)?",
    // Exercises Wave D1 (#714, decision 0237): @chdf/chdf/mcp createMcpServer + toLlmTools (OpenAI/Anthropic/Gemini) over the dogfood SemanticModel (L10-pure).
    frame: () => {
      const mcp = createMcpServer({
        name: "chdf-dogfood-mcp",
        model: semantic,
        catalog: model,
        maxRows: 50,
      });
      const mcpTools = mcp.listTools();
      const mcpResources = mcp.listResources();
      const openaiTools = toLlmTools(semantic, { provider: "openai" });
      const anthropicTools = toLlmTools(semantic, { provider: "anthropic" });
      const geminiTools = toLlmTools(semantic, { provider: "gemini" });
      if (mcpTools.length === 0 || mcpResources.length === 0 || openaiTools.length === 0 || anthropicTools.length === 0 || geminiTools.length === 0) {
        throw new Error("Expected non-empty MCP tools/resources and LLM tool definitions.");
      }
      return sdb.chdf.runs
        .summarize({ where: { status: "completed" }, by: "workflow", measures: ["runs", "failed"] })
        .assign({
          mcp_tools: lit(mcpTools.length, t.UInt16),
          llm_providers: lit(openaiTools.length + anthropicTools.length + geminiTools.length, t.UInt16),
        })
        .sortBy("workflow");
    },
  },
  {
    id: "refreshable-mv-backfill-wave-d2",
    asks: "Per workflow and UTC day, what are the completed run rollups alongside offline refreshable MV, partition backfill, and typed insertInto synthesis?",
    // Exercises Wave D2 (#715, decision 0238): synthesizeMv({ mode: "refreshable", refresh }), synthesizeBackfill(), and frame.insertInto() (L10-pure).
    frame: () => {
      const dailyRollup = completedRuns()
        .resample("1d", { on: "created_at", by: ["workflow"] })
        .agg((r) => ({
          runs: count(),
          total_s: r.duration_s.sum(),
          slowest_s: r.duration_s.max(),
        }));
      const rmv = synthesizeMv(dailyRollup, {
        mode: "refreshable",
        refresh: { every: "15 MINUTE", offset: "1 MINUTE", append: false },
        database: "chdf",
        tableName: "runs_daily_rmv_tgt",
        viewName: "runs_daily_rmv",
        orderBy: ["workflow", "created_at"],
      });
      const backfill = synthesizeBackfill(dailyRollup, "chdf.runs_daily_rmv_tgt", {
        partitionColumn: "created_at",
        partitions: [{ id: "202611", from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }],
        mode: "replacePartition",
        partitionBy: "toYYYYMM(created_at)",
      });
      const ins = dailyRollup.insertInto({ database: "chdf", table: "runs_daily_rmv_tgt" });
      if (!rmv.viewDdl.includes("REFRESH EVERY") || backfill.steps.length !== 1 || !ins.sql.includes("INSERT INTO")) {
        throw new Error("Expected refreshable MV DDL, partition backfill plan, and INSERT INTO statement.");
      }
      return dailyRollup.sortBy("workflow", "created_at");
    },
  },
  {
    id: "schema-ddl-migrations-wave-d3",
    asks: "Which open milestone issues exist alongside offline schema-as-code definitions, catalog-to-DDL export, and migration planning (defineTable, snapshotToDdl, planMigration)?",
    // Exercises Wave D3 (#716, decision 0239): @chdf/chdf/ddl defineTable(), snapshotToDdl(), and planMigration() (L10-pure).
    frame: () => {
      const runsV1 = defineTable({
        database: "chdf",
        name: "runs_audit",
        columns: {
          id: t.UInt64,
          workflow: t.LowCardinality(t.String),
          duration_s: t.UInt32,
        },
        engine: "MergeTree",
        orderBy: ["workflow", "id"],
      });
      const runsV2 = defineTable({
        database: "chdf",
        name: "runs_audit",
        columns: {
          id: t.UInt64,
          workflow: t.LowCardinality(t.String),
          duration_s: t.UInt64,
          event: t.LowCardinality(t.String),
        },
        engine: "MergeTree",
        orderBy: ["workflow", "id"],
      });
      const ddlPlan = snapshotToDdl(snapshot as unknown as CatalogSnapshot, { localEngines: true, databases: ["chdf"] });
      const migration = planMigration([runsV1], [runsV2]);
      if (!runsV1.toDDL().includes("CREATE TABLE") || ddlPlan.tables.length === 0 || migration.operations.length < 2) {
        throw new Error("Expected valid defineTable DDL, snapshotToDdl plan, and non-empty migration plan.");
      }
      return issues
        .filter((r) => [r.state.is.open, r.milestone.ne("")])
        .select("number", "title", "milestone")
        .assign({
          ddl_tables: lit(ddlPlan.tables.length, t.UInt16),
          mig_ops: lit(migration.operations.length, t.UInt16),
        })
        .sortBy("number");
    },
  },
  {
    id: "cursors-react-packs-wave-d4",
    asks: "After a lossless keyset cursor over completed CI runs, what are the next runs alongside React sealed query descriptors and Wave D4 pack macros (ops.replicaHealth, otel.counterRate, analytics.userPaths, genai.conversationSummary)?",
    // Exercises Wave D4 (#717, decision 0240): encodeCursor()/decodeCursor(), Frame.after(cursor), formatSql(),
    // @chdf/chdf/react sealedQueryOptions()/sealedInfiniteQueryOptions(), and Wave D4 pack macros (L10-pure).
    frame: () => {
      const cursorToken = encodeCursor({ workflow: "ci", id: 102n });
      const decoded = decodeCursor(cursorToken);
      if (decoded["workflow"] !== "ci" || decoded["id"] !== 102n) {
        throw new Error("Expected lossless bigint keyset cursor round-trip.");
      }
      const offlineRunner = {
        run: async () => {
          throw new Error("offline");
        },
      };
      const qOpts = sealedQueryOptions(offlineRunner, "runs_page", { workflow: "ci" });
      const infOpts = sealedInfiniteQueryOptions(offlineRunner, "runs_page", {
        cursorKeys: ["workflow", "id"],
        mapCursorParams: (cursor) => (cursor ? { after: cursor } : undefined),
      });
      if (qOpts.queryKey[2] !== "runs_page" || infOpts.initialPageParam !== null) {
        throw new Error("Expected deterministic React sealed query option descriptors.");
      }
      const replicaSql = ops
        .replicaHealth(
          tableRef("system", "replicas", {
            database: t.String,
            table: t.String,
            is_readonly: t.UInt8,
            is_session_expired: t.UInt8,
            queue_size: t.UInt32,
            absolute_delay: t.UInt64,
            total_replicas: t.UInt8,
            active_replicas: t.UInt8,
          }),
        )
        .sql().sql;
      const hourlySeries = completedRuns()
        .resample("1h", { on: "created_at", by: ["workflow"] })
        .agg((r) => ({ cum_s: r.duration_s.sum() }));
      const counterSql = otel.counterRate(hourlySeries, { value: "cum_s", on: "created_at", by: "workflow", per: "minute" }).sql().sql;
      const pathsSql = analytics.userPaths(completedRuns(), { entity: "workflow", on: "created_at", event: "conclusion", tieBreak: "id", maxSteps: 3 }).sql().sql;
      const convSql = genai.conversationSummary(completedRuns(), { sessionId: "workflow", on: "created_at", totalTokens: "duration_s" }).sql().sql;
      if (!formatSql(replicaSql).includes("FROM") || !counterSql.includes("lagInFrame") || !pathsSql.includes("leadInFrame") || !convSql.includes("argMax")) {
        throw new Error("Expected Wave D4 pack macros and formatSql() to compile cleanly.");
      }
      return completedRuns()
        .select("workflow", "id", "created_at", "duration_s", "conclusion")
        .sortBy("workflow", "id")
        .after(cursorToken)
        .limit(5);
    },
  },
  {
    id: "types-standard-schema-wave-f1",
    asks: "Which completed CI runs satisfy a Standard Schema v1.1-validated semantic request alongside DefinedTable inference and fromStandardSchema()?",
    // Exercises Wave F1 (#746, ADR 0243): DefinedTable .columns/~standard/$inferInsert, SemanticModel.requestSchema(),
    // TypeSpec["~standard"], and fromStandardSchema(schema) -> SchemaSpec (L10-pure).
    frame: () => {
      const defTbl = defineTable({
        database: "chdf",
        name: "runs_f1",
        columns: {
          id: t.UInt64,
          workflow: t.String,
          duration_s: t.UInt32,
          note: t.Nullable(t.String),
        },
        orderBy: "id",
        defaults: {
          duration_s: "0",
        },
      });
      const colOk = defTbl.columns.id["~standard"].validate(1n);
      const rowOk = defTbl["~standard"].validate({ id: 1n, workflow: "ci" });
      const reqStd = semantic.requestSchema({ allowTables: ["chdf.runs"] });
      const reqRes = reqStd["~standard"].validate({
        from: "chdf.runs",
        measures: ["runs", "failed"],
        by: ["workflow"],
        where: [{ col: "status", op: "eq", value: "completed" }],
        orderBy: [{ by: "workflow", dir: "asc" }],
      });
      const roundTripped = fromStandardSchemaSpec(defTbl);
      if (colOk.issues || rowOk.issues || reqRes.issues || !("id" in roundTripped)) {
        throw new Error("Expected Wave F1 Standard Schema v1.1 checks and fromStandardSchema() to succeed.");
      }
      return fromRequest(semantic, reqRes.value, { allowTables: ["chdf.runs"] });
    },
  },
  {
    id: "ai-lineage-mv-mosaic-cols-waves-f2-f8a",
    asks: "Which completed CI workflows are covered by AI SDK tools, plan lineage/diff, MV VDE planning, Mosaic URL state, cols.*, and nest()?",
    // Exercises Waves F2, F3, F6, F7, and F8a (L10-pure, 0 network).
    frame: () => {
      const aiTools = toAiTools(semantic, { softScanRows: 100_000, maxRows: 50 });
      const base = completedRuns().select("workflow", "id", "duration_s");
      const filtered = base.filter((r) => r.duration_s.gt(0));
      const lin = lineageOf(filtered);
      const diff = planDiff(base, filtered);
      const vde = planMvVde(
        completedRuns().groupBy("workflow").agg((r) => ({ runs: count(), total_s: r.duration_s.sum() })),
        { name: "ci_workflow_rollup", database: "chdf" },
      );
      const qs = requestToSearchParams({ from: "chdf.runs", by: ["workflow"], limit: 5 });
      const back = searchParamsToRequest(qs);
      const localNested = toLocal(
        fromRows([
          { workflow: "ci", id: 1, duration_s: 12 },
          { workflow: "ci", id: 2, duration_s: 18 },
        ]),
      )
        .assignEach(cols.numeric().exclude("id"), (c) => c.mul(2))
        .nest("entries", { by: ["workflow"], select: ["id", "duration_s"], agg: (r) => ({ total_s: r.duration_s!.sum() }) });
      if (
        !Object.keys(aiTools).length ||
        !lin.tables.length ||
        diff.classification === "identical" ||
        !vde.hash8 ||
        back.from !== "chdf.runs" ||
        localNested.collect().numRows !== 1
      ) {
        throw new Error("Expected Waves F2/F3/F6/F7/F8a pure builders to succeed.");
      }
      return completedRuns()
        .groupBy("workflow")
        .agg((r) => ({ runs: count(), total_s: r.duration_s.sum() }))
        .sortBy(desc("runs"), "workflow")
        .limit(5);
    },
  },
  {
    id: "lake-parquet-contracts-audience-waves-f4-f13",
    asks: "Which open issues remain visible alongside pure-JS Parquet, RFC 1952/1951 codecs, ODCS v3.2/Ossie interchange, Audience HTML, and static bundles?",
    // Exercises Waves F4, F5, F8b, F9–F11, and F13 (L10-pure, zero node:*).
    frame: () => {
      const sampleRows = [{ workflow: "ci", duration_s: 12, status: "completed" }];
      const pq = writeParquet(fromRows(sampleRows), { codec: "SNAPPY" });
      // Pre-computed RFC 1952 gzip payload for UTF-8 "ok" (avoids node:zlib inside L10-pure dogfood query).
      const gzOk = new Uint8Array([31, 139, 8, 0, 0, 0, 0, 0, 0, 3, 203, 207, 6, 0, 71, 221, 220, 121, 2, 0, 0, 0]);
      const decodedGz = new TextDecoder().decode(PARQUET_COMPRESSORS.GZIP!(gzOk, 2));
      const decodedAvro = new TextDecoder().decode(inflateAvroDeflate(gzOk, { maxOutputBytes: 16 }));
      const odcs = toOdcs({
        database: "chdf",
        table: "runs",
        columns: { workflow: t.String, duration_s: t.UInt32 },
        primaryKey: ["workflow"],
      });
      const odcsBack = fromOdcs(odcs);
      const checks = compileDataChecks("chdf.runs", [{ kind: "nullRate", column: "workflow", maxRate: 0.01 }]);
      const ossie = toOssie([{ database: "chdf", table: "runs", roles: { eventTime: "created_at" } }], { name: "chdf_dogfood" });
      const ossieBack = fromOssie(ossie);
      const view = defineAudienceView({
        title: "CI Digest",
        sections: [{ heading: "Summary", body: "Runs: {{table:runs}}" }],
      });
      const html = renderAudienceHtml(view, { runs: sampleRows });
      const staticOut = seal(
        { runs: completedRuns().select("workflow", "duration_s").limit(1) },
        { target: "static", staticData: { runs: sampleRows } },
      );
      if (
        pq.byteLength <= 0 ||
        decodedGz !== "ok" ||
        decodedAvro !== "ok" ||
        odcsBack.tables.length !== 1 ||
        !checks.sql.includes("SELECT") ||
        ossieBack.datasets.length !== 1 ||
        !html.includes("Content-Security-Policy") ||
        !staticOut.staticBundle
      ) {
        throw new Error("Expected Waves F4/F8b/F10/F13 pure builders to succeed.");
      }
      return issues
        .filter({ state: "open" })
        .select("number", "title")
        .sortBy("number")
        .limit(5);
    },
  },
  {
    id: "receipts-and-incremental-dbsp-waves-f14-f15",
    asks: "Which completed workflows route cleanly to ClickHouse incremental MV and Feldera/DBSP SQL while carrying a verified HMAC receipt chain?",
    // Exercises Waves F14 (ADR 0256) and F15 (ADR 0257) (L10-pure, explicit issuedAt).
    frame: () => {
      const simpleAgg = completedRuns()
        .groupBy("workflow")
        .agg((r) => ({ runs: count(), total_s: r.duration_s.sum() }));
      const statefulJoin = completedRuns()
        .leftJoin(pulls.select("head_sha", { pull_no: "number" }), { on: "head_sha" })
        .groupBy("workflow")
        .agg((r) => ({ runs: count(), max_pull: r.pull_no.max() }));
      const chPlan = planIncrementalization(simpleAgg, { database: "chdf", tableName: "runs_mv_target", viewName: "runs_mv" });
      const dbspPlan = planIncrementalization(statefulJoin, { viewName: "runs_pull_dbsp", lateness: "5 MINUTE" });
      const feldera = emitFelderaSql(statefulJoin, { viewName: "runs_pull_dbsp", lateness: "5 MINUTE" });
      const ledger = createReceiptLedger({ algorithm: "hmac-sha256", key: "dogfood-demo-key", keyId: "dg-1" });
      ledger.append({
        decision: "ALLOW",
        tool: "query_semantic_model",
        payload: { route: chPlan.route, planHash: chPlan.planHash },
        issuedAt: "2027-01-01T00:00:00.000Z",
      });
      const head = createReceipt({
        decision: "ALLOW",
        tool: "query_semantic_model",
        prevHash: ledger.headHash(),
        payload: { route: dbspPlan.route, hasView: feldera.viewDdl.includes("CREATE MATERIALIZED VIEW") },
        issuedAt: "2027-01-01T00:01:00.000Z",
        algorithm: "hmac-sha256",
        key: "dogfood-demo-key",
        keyId: "dg-1",
      });
      const chainRes = verifyReceiptChain([...ledger.list(), head], {
        key: "dogfood-demo-key",
        keyId: "dg-1",
        requireSignature: true,
        requireMonotonicTime: true,
      });
      if (
        chPlan.route !== "clickhouse-incremental-mv" ||
        dbspPlan.route !== "feldera-dbsp" ||
        !feldera.sql.includes("CREATE MATERIALIZED VIEW") ||
        !chainRes.ok
      ) {
        throw new Error("Expected Waves F14/F15 receipt chain and incrementalization checks to succeed.");
      }
      return statefulJoin.sortBy(desc("runs"), "workflow").limit(5);
    },
  },
  {
    id: "native-geo-h3-and-version-advisories-wave-g2",
    asks: "Which open issues are indexed alongside verified native ClickHouse Geo/H3 IR, lossless binary bytes, and server-version catalog metadata?",
    // Exercises Wave G2 (ADR 0258, #782, #788, #789): TGeo, TH3Index, closed L9-safe geo.*, Column.getBytes(), and Catalog.info().serverVersion + DictionaryInfo.layout.
    frame: () => {
      const catInfo = model.info();
      const rawBin = new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe]);
      const localBin = fromRows([{ id: 1, wkb: rawBin, pt: [-122.4194, 37.7749] as const }], {
        columns: { id: t.UInt32, wkb: t.String, pt: t.Point },
      });
      const localGeo = toLocal(localBin)
        .select((r) => ({
          id: r.id,
          lon: geo.lon(r.pt),
          dist_m: geo.haversineM(geo.lon(r.pt), geo.lat(r.pt), -122.2712, 37.8044),
          wkb: r.wkb,
        }))
        .collect();
      const geoSql = tableRef("geo", "sites", { lon: t.Float64, lat: t.Float64, h3: t.H3Index })
        .select((r) => ({
          cell: geo.toH3(r.lon, r.lat, 7),
          centroid: geo.h3ToGeo(r.h3),
          bbox: geo.mvtBbox(12, 655, 1583),
        }))
        .sql();
      const roundTripped = localGeo.col("wkb").getBytes(0);
      if (
        !catInfo.serverVersion ||
        catInfo.dictionaries[0]?.layout !== "FLAT" ||
        !roundTripped ||
        roundTripped[5] !== 0xff ||
        !geoSql.sql.includes("geotoh3_argument_order")
      ) {
        throw new Error("Expected Wave G2 geo.*, Column.getBytes(), and catalog serverVersion/layout checks to succeed.");
      }
      return issues
        .filter({ state: "open" })
        .select((r) => ({
          number: r.number,
          title: r.title,
          site_pt: geo.point(lit(-122.4194, t.Float64).add(r.number.cast(t.Float64).mul(0.0001)), lit(37.7749, t.Float64)),
          site_h3: geo.toH3(lit(-122.4194, t.Float64).add(r.number.cast(t.Float64).mul(0.0001)), lit(37.7749, t.Float64), 7),
          dist_from_sf_m: geo.haversineM(lit(-122.4194, t.Float64).add(r.number.cast(t.Float64).mul(0.0001)), lit(37.7749, t.Float64), -122.4194, 37.7749),
        }))
        .sortBy("number")
        .limit(5);
    },
  },
  {
    id: "geo-subpath-crosswalk-and-wkb-wave-g3",
    asks: "Which open issues pass coordinate hygiene checks and distance-decay scoring alongside verified @chdf/chdf/geo WKB/WKT codecs, M:N geoCrosswalk, and GeoParquet 1.1 metadata?",
    // Exercises Wave G3 (ADR 0260, #783, #790): @chdf/chdf/geo codecs (EWKB SRID, WKT), fanout-safe geoCrosswalk,
    // distanceDecay, guardCoords, and writeParquet() with GeoParquet 1.1 covering.bbox metadata.
    frame: () => {
      const pt = { type: "Point" as const, coordinates: [-122.4194, 37.7749] as const };
      const ewkb = toWkb(pt, { srid: 4326 });
      const back = parseWkb(ewkb);
      const wktBack = parseWkt(toWkt(pt));
      const pq = writeParquet(
        [{ id: 1, geometry: ewkb, bbox: { ymax: 37.8, xmax: -122.4, ymin: 37.7, xmin: -122.5 } }],
        {
          binaryColumns: ["geometry"],
          geo: {
            version: "1.1.0",
            primaryColumn: "geometry",
            columns: {
              geometry: {
                encoding: "WKB",
                geometryTypes: ["Point"],
                covering: { bbox: { xmin: ["bbox", "xmin"], ymin: ["bbox", "ymin"], xmax: ["bbox", "xmax"], ymax: ["bbox", "ymax"] } },
              },
            },
          },
        },
      );
      const xw = geoCrosswalk(
        toLocal([{ tract: "t1", pop: 1000, rate: 0.2 }]),
        toLocal([{ tract: "t1", zip: "94103", w: 0.6 }, { tract: "t1", zip: "94107", w: 0.4 }]),
        { sourceKey: "tract", targetKey: "zip", weightCol: "w", additiveCols: ["pop"], ratioCols: ["rate"] },
      )
        .sortBy("zip")
        .collect();
      if (
        back.srid !== 4326 ||
        wktBack.type !== "Point" ||
        pq.byteLength === 0 ||
        xw.numRows !== 2
      ) {
        throw new Error("Expected Wave G3 geo codecs, geoCrosswalk, and GeoParquet 1.1 writer checks to succeed.");
      }
      return issues
        .filter({ state: "open" })
        .assign((r) => ({
          lon: lit(-122.4194, t.Float64).add(r.number.cast(t.Float64).mul(0.0001)),
          lat: lit(37.7749, t.Float64),
        }))
        .filter((r) => guardCoords(r.lon, r.lat))
        .select((r) => ({
          number: r.number,
          title: r.title,
          decay_w: distanceDecay(
            geo.haversineM(r.lon, r.lat, -122.4194, 37.7749),
            { kind: "exponential", scale: 5000 },
          ).round(6),
        }))
        .sortBy("number")
        .limit(5);
    },
  },
  {
    id: "domain-packs-ewma-log-returns-and-sre-wave-g4",
    asks: "How do open issues trend under causal ts.ewma and log returns alongside verified otel.burnRateAlert, ops.liveQueries, and ops.queryErrors diagnostics?",
    // Exercises Wave G4 (ADR 0261, #791): ts.ewma(), ts.returns({ kind: "log" }), otel.burnRateAlert(),
    // ops.liveQueries(), and ops.queryErrors() with rounded Float64 outputs for chdb vs server parity.
    frame: () => {
      const spLoc = toLocal(
        fromRows(
          [
            { Timestamp: "2026-01-01T00:50:00.000Z", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", StatusCode: "Error" },
            { Timestamp: "2026-01-01T00:57:00.000Z", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", StatusCode: "Error" },
            { Timestamp: "2026-01-01T00:57:00.000Z", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", StatusCode: "OK" },
          ],
          { columns: { Timestamp: t.DateTime64(3, "UTC"), ServiceName: t.String, SpanKind: t.String, StatusCode: t.String } },
        ),
        { now: "2026-01-01T01:00:00.000Z" },
      );
      const br = otel.burnRateAlert(spLoc, { objective: 0.99, longWindow: "1h", shortWindow: "5m", burnThreshold: 10 }).collect();
      const lq = ops.liveQueries(
        toLocal(
          fromRows(
            [{ query_id: "q1", user: "default", query: "SELECT 1", elapsed: 15, read_rows: 10, read_bytes: 80, memory_usage: 1024, peak_memory_usage: 2048, is_cancelled: 0, is_internal: 0 }],
            { columns: { query_id: t.String, user: t.String, query: t.String, elapsed: t.Float64, read_rows: t.UInt64, read_bytes: t.UInt64, memory_usage: t.Int64, peak_memory_usage: t.Int64, is_cancelled: t.UInt8, is_internal: t.UInt8 } },
          ),
        ),
        { onlyWarnings: true },
      ).collect();
      const qe = ops.queryErrors(
        toLocal(
          fromRows(
            [{ name: "UNKNOWN_IDENTIFIER", code: 47, value: 3, last_error_time: "2026-01-01T00:55:00Z", last_error_message: "bad col", remote: 0 }],
            { columns: { name: t.String, code: t.Int32, value: t.UInt64, last_error_time: t.DateTime("UTC"), last_error_message: t.String, remote: t.UInt8 } },
          ),
          { now: "2026-01-01T01:00:00.000Z" },
        ),
        { window: "1h" },
      ).collect();
      if (br.numRows !== 1 || lq.numRows !== 1 || qe.numRows !== 1) {
        throw new Error("Expected Wave G4 SRE & ops diagnostics checks to produce 1 row each.");
      }
      return issues
        .filter({ state: "open" })
        .assign((r) => ({ score: r.number.cast(t.Float64).add(10) }))
        .pipe(ts.returns({ value: "score", orderBy: "number", kind: "log" }))
        .pipe(ts.ewma({ value: "score", orderBy: "number", rows: 3 }))
        .select((r) => ({
          number: r.number,
          title: r.title,
          log_ret: r.score_ret.round(6),
          ewma_score: r.score_ewma.round(6),
        }))
        .sortBy("number")
        .limit(5);
    },
  },
];

