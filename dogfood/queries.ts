// The questions this project asks of its own data, written in chdf.
//
// Every question is a thunk, because some use verbs the contracts specify and
// the build does not have yet. Those still have to type-check here, which is
// rung 1 of the ladder in dogfood/README.md. A question climbs on its own as the
// tool grows: nobody edits this file to promote it.

import { count, type CompiledQuery } from "../src/index.ts";
import { issues, laws, pulls, runs } from "./schema.ts";

/** Any frame, whatever its schema. `AnyFrame` has no `sql()`, so the questions say what they need (friction: see dogfood/README.md). */
export interface Compilable {
  sql(): CompiledQuery;
}

export interface Question {
  readonly id: string;
  readonly asks: string;
  readonly frame: () => Compilable;
}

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
    id: "triage",
    asks: "What is open and not in the plan?",
    frame: () =>
      issues
        .filter((r) => [r.state.is.open, r.milestone.eq("")])
        .select("number", "title", "kind")
        .sortBy("number"),
  },
  {
    id: "doing",
    asks: "What is in flight?",
    frame: () => issues.filter((r) => r.status.is.doing).select("number", "title", "milestone").sortBy("number"),
  },
  {
    id: "kinds",
    asks: "What kinds of work are open?",
    frame: () => issues.filter((r) => r.state.is.open).valueCounts("kind"),
  },
  {
    id: "friction",
    asks: "How much friction has dogfooding found, and how much is fixed?",
    frame: () =>
      issues
        .filter((r) => r.kind.is.friction)
        .agg((r) => ({ found: count(), fixed: count().where(r.state.is.closed), open: count().where(r.state.is.open) })),
  },
  {
    id: "ci",
    asks: "Is CI fast and green?",
    frame: () =>
      runs
        .groupBy("workflow")
        .agg((r) => ({
          runs: count(),
          failed: count().where(r.conclusion.is.failure),
          mean_s: r.duration_s.mean(),
          p95_s: r.duration_s.quantile(0.95),
          slowest_s: r.duration_s.max(),
        }))
        .sortBy("workflow"),
  },
  {
    id: "review",
    asks: "How long does a pull request stay open?",
    frame: () =>
      pulls
        .filter((r) => r.state.is.merged)
        .agg((r) => ({ merged: count(), median_hours: r.hours_open.median(), slowest_hours: r.hours_open.max() })),
  },
  {
    id: "laws",
    asks: "How many laws are checked at their recorded evidence?",
    frame: () =>
      laws
        .groupBy("due")
        .agg((r) => ({ checked: count().where(r.checked), laws: count() }))
        .sortBy("due"),
  },

  // ---- Specified, not built yet. The report says what each waits for. ------
  {
    id: "throughput",
    asks: "How many issues close each week?",
    frame: () =>
      issues
        .filter((r) => r.state.is.closed)
        .resample("1w", { on: "closed_at", tz: "UTC" })
        .agg(() => ({ closed: count() })),
  },
  {
    id: "ci-week",
    asks: "How has CI behaved over the last seven days?",
    frame: () => runs.last("7d", { on: "created_at" }).groupBy("conclusion").agg(() => ({ runs: count() })),
  },
  {
    id: "slow-days",
    asks: "Which days had CI runs slower than twice the mean?",
    frame: () =>
      runs
        .assign((r) => ({ mean_s: r.duration_s.mean().over({ by: "workflow" }) }))
        .filter((r) => r.duration_s.gt(r.mean_s.mul(2)))
        .select("workflow", "created_at", "duration_s"),
  },
];
