# 0079: Front-load M2 declarative ergonomics and ship a deployable thin slice of M3+M4 next

2026-11-30 · accepted · issues #46, #47, #48, #240, #265, #266, #267, #268 · the owner's ruling

**Context.** With M1C complete (`W1` #41, `W2` #42, `W3` #43, `W4` #44, `D1` #45 all shipped and dogfood questions running natively at rung 4 over `chdf`'s own `Transport` and `collect()`), chdf has a working end-to-end execution stack over ClickHouse 26.8 and 26.11 (`236 / 253` contract members built, `core` at `92.0 kB` gzip / `100.0 kB` ceiling). Remaining work spans a wide M2 backlog (syntax & declarative model packages plus specialized time-series/as-of/pack compiler packages), M3 (controls/hydration, client cache, cost guard, overflow diagnostics), and M4 (sealing, endpoint/gateway deployment, CLI). Executing every lower-level M2 time-series package before reaching ergonomics, `summarize()`/`rollup()`, `values()` hydration, cost guard, and `chdf seal` would delay a deployable, joyful declarative analytics product unnecessarily.

**Decision.** Recorded from the owner's 2026-11-30 confirmation:

1. **M2 Wave 1 (front-loaded high-leverage ergonomics, declarative analytics, and query quality).** Execute in order before the remaining lower-level M2 packages:
   - **SYN1 (#265)**: Ibis+ chain ergonomics (`filter({...})`, object overloads on `agg`/`assign`/`select`, mapped-key joins + `leftJoin`/`semiJoin`/`antiJoin`, `desc()`/`asc()` sort specs, computed `groupBy`).
   - **SYN2 (#266)**: Formula `expr` ergonomics (typed predicate formula for `filter()`, reductions inside `expr` in `.agg()`).
   - **SYN3 (#267 / #168)**: Declarative model measures, derived dimensions, declared m:1 relations, `summarize()`, `rollup()`, and validated JSON analytical requests.
   - **A18 (#240)**: Missing expression lowerings (`when`, `fillNull`, `isNaN`, `nanToNull`, string/bytes/array/map built-ins, `at()`, casts, approximate `nunique`/`quantile`).
   - **PERF1 (#268)**: Pass 2 projection pushdown (column pruning across joins/subqueries) and filter-only join to semi-join lowering.
   - Whenever `core` approaches the `100.0 kB` gzip ceiling (decision 0074), reclaim headroom by pruning dead `enable_analyzer=0` compiler workarounds in `src/sql.ts` (authorized by decision 0075).
2. **Deployable M3+M4 thin slice next.** Immediately after M2 Wave 1, ship the minimal production deployment loop before completing the remaining M2 time-series/pack packages:
   - **M3 thin slice (#47)**: Client memory cache (`cached()` + L11/§11.2 identity-partitioned keys), pre-flight cost guard (`estimate()` + `budget` enforcement), and `values()` UI control hydration (plus `describe()`).
   - **M4 thin slice (#48)**: `chdf seal` + `chdf pull` CLI, `endpoint` transport for sealed queries, and signed/locked request verification for hosted apps and agents.
3. **M2 Wave 2 afterwards.** Return to the remaining M2 packages (`T2` #230, `T3e` #231, `T4` #232, `J2` #233, `J3` #234, `J4` #235, `V1` #239, `A11c` #241, `R1` #238, `R2` #236, `P2` #237) and remaining M3/M4/M5 items (`#264` Cloud probes, `#269` PERF2, `#270` PERF3, `#49` M5 local frames).

**Evidence.**

- Owner confirmation recorded on 2026-11-30 following M1C completion (`352e388`).
- At `352e388`, `npm run gates` passes 10/10 (`475` tests, `38 / 48` laws checked, `236 / 253` contract members built, all 32 answering dogfood questions at rung 4 `native`).

**Consequences.**

- Users get concise Ibis+ syntax, declarative measures/relations/`summarize()`/`rollup()`, complete expressions, column-pruned SQL, UI control hydration, caching/cost guard, and sealed deployment in the shortest critical path.
- Specialized time-series/as-of/pack-builder packages (`resample`, `asofJoin`, `latestBy`, `checkCausal`, `Builders.*`) stay queued behind the deployable product slice rather than blocking it.
- M2 milestone closure in `LAWS.md` waits until M2 Wave 2 also completes all M2-due laws (`L12/time`, `S10`, `S15/buckets`, `S16`, `S17`, `S20`).
