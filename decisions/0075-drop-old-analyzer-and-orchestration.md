# 0075: Drop the old analyzer, unblock M1C, approve #168, and tighten CI and orchestration

2026-11-30 · accepted · issues #15, #40, #41, #168, #175, #200, #264 · the owner's ruling

**Context.** A comprehensive review of the repository at `7dba510` against the product goal (TypeScript/JavaScript dataframe over ClickHouse for browser console, hosted apps and simple UIs, finance and real-estate analytics, schema + values hydration) surfaced four bottlenecks:

1. **Old analyzer cost.** Supporting ClickHouse 26.8 with `enable_analyzer=0` (removed by ClickHouse in 26.9+/26.11) added substantial complexity to `src/sql.ts`, inflated the core bundle, added matrix cells to `nightly.yml`, and left obsolete issues (#162, #163, #183).
2. **Mechanical backlog inversion.** Because #41 (W1, M1C) waited on #15 (ClickHouse Cloud readonly probing, labelled `owner`), and #40 (S3, M1B) had a circular dependency on #22 (E11), agents picked up M2 offline compiler packages while M1C (transport, Arrow/RowBinary codecs, results and terminals) remained 0/5.
3. **CI burn and flakiness.** Running 24 conformance cells daily in `nightly.yml` exhausted private-repo Actions minutes (#200), and three fixed wall-clock test bounds risked flakiness on busy runners (#175).
4. **Syntax, performance and ergonomics integration.** Issue #168 (declarative `summarize`, model measures, derived dimensions, relations and `rollup`), Ibis+ chain and `expr` ergonomics, and concrete performance risks (Pass 2 projection pushdown, `arrayMap(...)[1]` throughput on large scans, CTE duplicate scans and `ewm` memory) needed explicit plan integration and milestone ergonomics passes.

**Decision.** Recorded from the owner's 2026-11-30 rulings:

1. **Drop `enable_analyzer=0` support.** chdf targets ClickHouse 26.8 LTS and newer with the default (new) analyzer. `enable_analyzer=0` is removed from `PROFILES` in `tools/conformance.ts`, `.github/workflows/nightly.yml`, `test/support.json`, `README.md`, `AGENTS.md` and `spec/spec.md` §14. Issues #162, #163 and #183 are closed as not planned. Existing compiler lowerings need not be stripped immediately, but new lowerings and tests are not required to satisfy the old analyzer.
2. **Approve #168 and the Ibis+ syntax/ergonomics plan.** Named model measures, derived dimensions, declared relationships, `summarize()`, `rollup()`, record-shorthand `filter({...})`, mapped-key joins, `desc()` sorting, object overloads, computed `groupBy`, typed predicate `expr` and aggregate `expr` are adopted into M2 (packages SYN1 #265, SYN2 #266, SYN3 #267).
3. **Decouple M1C from ClickHouse Cloud.** Cloud-specific readonly/capability refinements are tracked as an additive follow-up (#264, M3). Self-managed 26.8/26.11 probes suffice to build and ship M1C (#41–#45). The circular dependency between #40 (S3) and #22 (E11) is removed so M1B can finish and reclaim core bundle headroom before M1C lands.
4. **Update orchestration (`AGENTS.md` and status report).** Agents pick the earliest unblocked milestone on the critical path (finish M1B and M1C before M2); Cloud-only refinements do not block self-managed core work; each milestone carries a small ergonomics and bug-fix pass; performance risks (PERF1 #268, PERF2 #269, PERF3 #270) and bundle headroom are tracked in the plan and status report.
5. **Reduce CI burn and flakiness.** `.github/workflows/nightly.yml` runs weekly (`43 3 * * 0`) plus on-demand `workflow_dispatch` rather than daily, without `enable_analyzer=0` cells. The hostile-snapshot wall-clock bound in `test/catalog.test.ts` (#175) is calibrated against an in-process baseline rather than a hard-coded busy-machine cutoff, and `BUDGETS.md` corrects its stale gate-duration note.

**Evidence.**

- Owner rulings recorded in the working session on 2026-11-30.
- `npm run gates` passes on this branch with `tools/conformance.ts`, `.github/workflows/nightly.yml`, `test/support.json` and `README.md` in agreement.

**Consequences.**

- M1B (#40 bundle split) and M1C (#41–#45 wire, codecs, results, terminals) are immediately unblocked and move to the front of "Ready to pick up".
- Conformance CI minutes drop by ~87% (from 24 jobs/day to 22 jobs/week plus on-demand dispatch).
- Future compiler lowerings (M2 windows, `resample`, `asofJoin`, `shift`/`diff`) no longer carry old-analyzer workarounds.
