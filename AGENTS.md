# Working on chdf

This file is the whole process. It is short on purpose: if something here is unclear or wrong, fix it in the pull request where you noticed.

## The loop

1. **Pick.** Read the issue labelled `status` (or run `npm run status -- --live`). Follow the owner-confirmed post-M1C ordering (decision 0079): **M2 Wave 1** (`SYN1` #265 → `SYN2` #266 → `SYN3` #267/#168 → `A18` #240 → `PERF1` #268), then the **deployable M3+M4 thin slice** (client cache, cost guard, `values()`/`describe()`, `chdf seal`/`chdf pull` CLI and endpoint transport), then the remaining M2/M3/M4/M5 packages in earliest-milestone order. Never let a Cloud-only refinement block local/self-managed core packages: spin Cloud-specific probes out as additive follow-ups (decision 0075). Each milestone includes a small ergonomics and bug-fix pass alongside its core packages. Add the `doing` label: to a package, and to anything else that takes a branch, such as an owner's ruling to record.
2. **Read.** The issue's "Done when" list is the acceptance. The sections of `spec/spec.md` it names are the meaning. `spec/contracts.ts` is the shape. `LAWS.md` is what must stay true. `npm run guide` is the DSL itself in one reading: read it before writing a chain or a test of one.
3. **Build** on a branch, in the smallest change that makes "Done when" true. Tests go beside the change, and each test names the law or rule it covers and the evidence it gives: `L8 [property]: …`, `S3, S11 [fixture]: …`, and `L8/wire [property]: …` for the later part of a law that has two rows. The `laws` gate reads those names. When a law becomes checked, `npm run laws -- --pin` and commit the line it adds.
4. **Use it.** If you built a capability, a question in `dogfood/queries.ts` must use it: one that was waiting climbs on its own, or you add one. Whatever was awkward becomes a `kind:friction` issue now, not later.
5. **Check.** `npm run gates`. If `dogfood/golden/` or `spec/rejections.txt` changed and you meant it, `npm run golden` and read the diff. If `size` or `type cost` fails on growth the change is for, `npm run budgets -- --pin`, read the diff, and say in the pull request why the number moved. If the SQL the printer writes changed, the embedded engine is not enough: run `test/engine.test.ts` and `test/reference.test.ts` on the baseline server by default and with `min_count_to_compile_expression=0`, and on the newest release the same way (decision 0075 dropped `enable_analyzer=0`); run `tools/reductions.ts` the same way if a lowering or a cell changed (Commands); and dispatch the conformance matrix on the branch before you merge, which runs every profile.
6. **Ship.** One pull request, `Closes #n`, squash-merge when CI is green. The status issue rewrites itself on a push to `main` and once a day. When you change what it shows without a push (a label, a new issue, a ruling recorded on one), run it: `gh workflow run status.yml`. Read it again after a merge. On the host, `main` requires one check, named `gates`. While Actions cannot start (#200, open until the owner closes it), the owner's ruling recorded there holds: `npm run gates` passing locally is the bar, the pull request says so, the local server runs of step 5 stand in for the matrix, and the status issue is rewritten by hand after each merge (Commands).

## Rules

- **Authority.** `LAWS.md`, then `spec/contracts.ts`, then the prose of `spec/spec.md`, then the code. When they disagree, the higher one is right and the lower one has a defect.
- **The spec is locked.** Changing `spec/spec.md`, `spec/contracts.ts`, the formula grammar `spec/expr.ebnf`, the source grammar `spec/source.ebnf` or `LAWS.md` needs a file in `decisions/` in the same pull request. The gate enforces it. If the spec is wrong, say so in a decision record; do not code around it.
- **When a check fails, the code changes.** Never weaken a test, a rejection or a golden file to get to green. Weakening or removing a law, and the expected values under `fixtures/`, wait for the owner (@DevinRB).
- **A milestone is closed by a decision record** that moves the line `Last milestone closed` in `LAWS.md`, and in no other way. The `laws` gate is red until every law due by that milestone has its check.
- **The public types are the contracts.** `src/index.ts` exports values typed by `spec/contracts.ts`. Do not add public surface the contracts lack.
- **Specified and not built refuses by name.** Use `notYet("thing()")` from `src/errors.ts`. Never leave something the contracts name undefined: the gates fail on it.
- **Every value is a parameter and every identifier is quoted** (L8). No string that came from a user is ever spliced into SQL.
- **Nothing in `src/` touches the network, the clock, randomness or storage** unless it returns a Promise (L10).
- **No run-time dependencies** in the core entry point. The `size` gate fails on one.
- **An unverified lowering is a hypothesis.** If SQL has to mean something, pin it on the engine in `test/engine.test.ts` under the settings that could change it.
- **Nothing lives only in a session.** What is found, ruled or offered while working is written down before the session ends: a finding in an issue, a ruling in a decision record, a question for the owner in a `kind:decision` issue labelled `owner`, and work left for another package in that package's issue. What was said in a chat is not a record.

## Stop and ask

Open a `kind:decision` issue, labelled `owner` if it needs the owner, and stop work on that thread when:

- a law cannot be met as written,
- the spec contradicts itself or the server,
- the change would publish something, change the licence, or spend money,
- you would need a credential you do not have.

## Layout

| Path | Holds |
| :-- | :-- |
| `spec/` | The specification, the contracts (the public types), their type tests, the grammars of a formula and of canonical source, each with its corpus, and the pinned reasons for each rejection. `spec/data/` holds the normative tables as data: the `xref` gate fails when one disagrees with the spec table or the contracts it mirrors |
| `LAWS.md` | What must always be true, with the check for each |
| `BUDGETS.md` | What chdf may cost, as measured. The gates read their numbers from it. A ceiling there moves only by a decision record |
| `decisions/` | Why things are the way they are |
| `src/` | The library. `index.ts` is the entry point |
| `fixtures/` | The databases the semantic rules are checked against: tables, rows and pinned expected rows, the sheet the owner reviewed them from, and the record of that review. See `fixtures/README.md` |
| `test/` | Unit, golden and engine tests. `fixture.ts` is the small table the engine tests read, and `fixtures.test.ts` holds every source to `fixtures/`. `reference.ts` is the reference interpreter, `generate.ts` the plan generator, and `differential.ts` holds the two to each other and lists what is known to disagree |
| `dogfood/` | The project's own data as chdf tables, the catalog snapshot pulled of them, the questions asked of it, and the report. See `dogfood/README.md` |
| `tools/` | The gates and what they call |
| `experiments/` | One directory per experiment: the method, the script and the raw results behind a decision |
| `docs/history/` | The review and the plan that led here. Not maintained |

## Commands

| | |
| :-- | :-- |
| `npm run gates` | Every check, four to six minutes on a shared machine. Add names to run some: `npm run gates -- tests size` |
| `npm test` | The tests alone. `CHDF_REFERENCE_CASES=5000 node --test test/reference.test.ts` is the long differential run |
| `npm run golden` | Re-pin `dogfood/golden/` and `spec/rejections.txt` after an intended change |
| `npm run budgets` | Measure every row of `BUDGETS.md`, on both compilers. `-- --pin` writes the measured rows after an intended change |
| `npm run status` | The dogfood report on the fixture. `-- --live` uses this repository's data (`GITHUB_REPOSITORY`, `GITHUB_TOKEN`) |
| `npm run guide` | What `guide()` returns: every verb, operator, law, rule and code, generated from `spec/data/`. `-- --size` measures it |
| `node tools/data.ts --write` | Regenerate `spec/data/types.json` and `reductions.json` after the contracts change, and `rules.json` after `LAWS.md` does |
| `npm run laws` | The tests, then one line per row of `LAWS.md`. `-- --at M1A` lists what closing M1A needs; `-- --pin` re-pins the checked rows |
| `npm run surface` | Every member the contracts specify, and whether it is built |
| `npm run browsers` | The L1, L2 and L10 fixtures of the builders, bundled and run in Node, Chromium and Firefox, as a table. Not a gate: a run to make and record (`-- --record`, `experiments/A4/`) when the builders or the namespaces change |
| `node tools/pull.ts` | Pull again the catalog snapshots the repository commits, from the embedded engine: `dogfood/catalog.json` with its types, after `dogfood/tables.ts` changes, and `fixtures/discovery.snapshot.json`, after the discovery fixture's declaration does |
| `npm run support` | Rewrite the README's support table from `test/support.json`, after putting a nightly run's `support` artifact there. `tools/conformance.ts` says how a cell is run on a server |
| `docker run -d --name ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -v "$PWD/tools/clickhouse/no-metric-log.xml:/etc/clickhouse-server/config.d/z_no_metric_log.xml" -p 28123:8123 clickhouse/clickhouse-server:26.8` | The baseline server, on this machine, without `system.metric_log`: its merges exhaust the descriptors of a container that has run for days (#215). `CHDF_ENGINE_URL=http://127.0.0.1:28123 CHDF_ENGINE_RESET=1 node tools/conformance.ts run --server baseline` runs a cell of the matrix on it, and `CHDF_ENGINE_PROFILE=<profile>` in front runs the cell of that profile: `min_count_to_compile_expression=0` is what a server does with an expression it has met before (decision 0075 dropped `enable_analyzer=0`). The same variables in front of `node --test test/reference.test.ts` run the generated plans there; `CHDF_REFERENCE_CASES=5000` is the long run. Where a proxy is set, `NO_PROXY=127.0.0.1` |
| `gh workflow run nightly.yml --ref <branch>` | The conformance matrix on a branch: both servers under every profile |
| `gh workflow run status.yml` | Rewrite the issue labelled `status` now. It runs by itself on a push to `main` and once a day, and on nothing else: a label, a new issue or a comment does not start it |
| `GITHUB_REPOSITORY=DevinRB/chdf GITHUB_SHA=$(git rev-parse HEAD) NODE_USE_ENV_PROXY=1 node dogfood/report.ts --live --issue` | The same, by hand, from a checkout of `main`: what to run while Actions cannot start (#200). `NODE_USE_ENV_PROXY=1` makes Node's `fetch` use `HTTPS_PROXY` where the network goes through a proxy |
| `docker run -d --name chnew -e CLICKHOUSE_SKIP_USER_SETUP=1 -v "$PWD/tools/clickhouse/no-metric-log.xml:/etc/clickhouse-server/config.d/z_no_metric_log.xml" -p 28141:8123 clickhouse/clickhouse-server:latest` | The newest release beside the baseline, on another port. The same variables point a run at it: `CHDF_ENGINE_URL=http://127.0.0.1:28141 CHDF_ENGINE_RESET=1`, and `CHDF_ENGINE_PROFILE` in front for a profile |
| `CHDF_ENGINE_URL=http://127.0.0.1:28123 CHDF_ENGINE_RESET=1 node tools/reductions.ts` | Derive the cells of `spec/data/reductions.json` on a server and hold each to the reference interpreter: it prints the problems and a count. `--write` writes them, on the embedded engine as well as on a server |
