# Working on chdf

This file defines the full development process. Keep it concise: if something here is unclear or outdated, fix it in the pull request where you encounter it.

## The loop

1. **Pick.** Read the issue labelled `status` (or run `npm run status -- --live`). All `759 / 759` contract members are built (`dogfood/golden/surface.txt`); prioritize ergonomics, polish, milestone closure, and release readiness in earliest-milestone order. Never let a Cloud-only refinement block local/self-managed core work: spin Cloud-specific probes out as additive follow-ups (decision 0075). Add the `doing` label to any package or task that requires a branch (including recording an owner ruling).
2. **Read.** Check the issue's "Done when" checklist for acceptance criteria, the referenced sections of `spec/spec.md` for semantics, `spec/contracts.ts` for public types, and `LAWS.md` for invariants. Run `npm run guide` for a concise reference of the DSL before writing chains or tests.
3. **Build** on a branch using the smallest change that satisfies "Done when". Add tests alongside the implementation; each test name must include the law or rule IDs and evidence level (for example, `L8 [property]: …`, `S3, S11 [fixture]: …`, or `L8/wire [property]: …` for multi-row laws). The `laws` gate parses these names. When a law starts passing, run `npm run laws -- --pin` and commit the updated file.
4. **Use it.** Any new capability must be exercised by a question in `dogfood/queries.ts` (either an existing waiting question advances automatically, or you add a new one). File a `kind:friction` issue immediately for anything awkward to express.
5. **Check.** Run `npm run gates`. If `dogfood/golden/` or `spec/rejections.txt` changed intentionally, run `npm run golden` and review the diff. If `size` or `type cost` fails due to expected growth, run `npm run budgets -- --pin`, review the diff, and explain the change in the pull request. If SQL output changed, embedded ClickHouse alone is not sufficient: run `test/engine.test.ts` and `test/reference.test.ts` against both the baseline and latest server containers using default settings and `min_count_to_compile_expression=0` (decision 0075 dropped `enable_analyzer=0`), run `tools/reductions.ts` the same way if a lowering or reduction cell changed (see Commands), and dispatch the conformance matrix workflow on the branch before merging.
6. **Ship.** Open one pull request with `Closes #n` and squash-merge once GitHub Actions CI (`ci.yml`) is green. Branch protection on `main` requires the `gates` check. The `status` issue updates automatically via `status.yml` on pushes to `main` and once a day; after non-push changes (labels, new issues, recorded rulings), trigger it via `gh workflow run status.yml` (or use the manual fallback command below if running offline) and re-check it after merging. Dispatch `nightly.yml` on branches that change SQL output before merging.

## Rules

- **Authority.** `LAWS.md` takes precedence over `spec/contracts.ts`, which takes precedence over `spec/spec.md`, which takes precedence over the implementation. When two disagree, the higher source is authoritative and the lower one has a defect.
- **The spec is locked.** Changes to `spec/spec.md`, `spec/contracts.ts`, `spec/expr.ebnf`, `spec/source.ebnf`, or `LAWS.md` require a decision record in `decisions/` in the same pull request (enforced by a gate). If the spec is wrong, document the change in a decision record rather than working around it in code.
- **When a check fails, fix the code.** Never weaken a test, rejection expectation, or golden file to get green. Weakening or removing a law, or changing expected values under `fixtures/`, requires owner (@DevinRB) approval.
- **Milestones close via decision record.** A milestone closes only via a decision record that updates `Last milestone closed` in `LAWS.md`. The `laws` gate fails until every law due by that milestone passes.
- **Public types match the contracts.** `src/index.ts` exports values typed by `spec/contracts.ts`. Do not add public API surface not defined in the contracts.
- **Unbuilt specified features throw `E-CAPABILITY`.** Use `notYet("thing()")` from `src/errors.ts`. Never leave a contract member undefined — the coverage gate fails on missing members.
- **Parameterize values and quote identifiers (L8).** Never interpolate user-provided strings into SQL.
- **Keep synchronous APIs pure (L10).** Nothing in `src/` may touch the network, clock, randomness, or storage unless it returns a `Promise`.
- **No runtime dependencies** in the core entry point (enforced by the `size` gate).
- **Verify every lowering against ClickHouse.** An unverified SQL lowering is only a hypothesis. Pin its behavior in `test/engine.test.ts` under every server setting that could affect it.
- **Record decisions and findings persistently.** Do not leave findings, rulings, or follow-ups only in chat: log findings as issues, rulings as decision records, questions for the owner as `kind:decision` issues labelled `owner`, and deferred work in the relevant package's issue.

## Stop and ask

Open a `kind:decision` issue (labelled `owner` if it requires owner input) and pause work on that thread when:

- a law cannot be met as written,
- the spec contradicts itself or ClickHouse server behavior,
- the change would publish a package, change the license, or spend money,
- required credentials are unavailable.

## Layout

| Path | Holds |
| :-- | :-- |
| `spec/` | Specification, public TypeScript contracts, contract type tests, formula (`expr.ebnf`) and canonical source (`source.ebnf`) grammars with corpora, and pinned rejection messages. `spec/data/` stores normative tables as JSON; the `xref` gate validates them against the spec and contracts. |
| `LAWS.md` | Project invariants and the test check required for each. |
| `BUDGETS.md` | Measured bundle-size and type-check budgets read by the gates. Ceilings change only via a decision record. |
| `decisions/` | Architecture decision records. |
| `src/` | Library source code (`index.ts` is the core entry point). |
| `dist/` | Built npm release artifacts (`npm run build`): ESM bundles, `.d.ts` declarations, and executable `dist/cli.js` (gitignored). |
| `demo/` | Interactive ClickHouse Playground SPA, Monaco TypeScript editor, committed Playground catalog snapshot, build/serve scripts, and Playwright E2E harness. See `demo/README.md`. |
| `site/` | Deterministic VitePress documentation site generator (`site/generate.ts`), theme, `llms.txt` / `llms-full.txt` agent hooks, and built static output (`site/dist/`, gitignored). |
| `examples/` | CI-typechecked runnable integration examples (Node.js, MCP agent, DDL & writes, React sealed cursors, Next.js, Cloudflare Workers, `chdb`, Arrow + Python, Grafana, `dbt`, S3/R2/Iceberg). |
| `editors/vscode/` | Zero-config VS Code / Cursor / Windsurf companion extension bundling `@chdf/chdf/ts-plugin`, TextMate formula grammar, offline guide, and SQL / Result-Row Preview CodeLens. |
| `docs/` | Long-form documentation guides (object storage & Iceberg, IDE & TypeScript 7 support, SemVer & deprecation policy, known limitations) plus archived history under `docs/history/`. |
| `fixtures/` | Databases and pinned expected results used to test semantic rules, plus the owner review sheet and review digest. See `fixtures/README.md`. |
| `test/` | Unit, golden, and engine tests. `fixture.ts` holds the small table used by engine tests; `fixtures.test.ts` validates every execution source against `fixtures/`. `reference.ts` is the reference interpreter, `generate.ts` generates random plans, and `differential.ts` compares the two and tracks known discrepancies. |
| `dogfood/` | Project tracking tables modeled in chdf, their pulled catalog snapshot, dogfood queries, and the status report generator. See `dogfood/README.md`. |
| `tools/` | Gate runners and supporting CLI scripts. |
| `experiments/` | One directory per experiment containing methodology, scripts, and raw results backing decision records. |

## Commands

| | |
| :-- | :-- |
| `npm run gates` | Run all gates (4–6 minutes on a shared machine). Pass gate names to run a subset, e.g. `npm run gates -- tests size`. On memory-constrained hosts (<= 8 GiB RAM), prefix `NODE_OPTIONS=--max-old-space-size=4096` when running `tsc` or `node tools/gates.ts typecheck`. On <= 2-vCPU hosts with command timeouts, shard Phase 2 via `npm run gates -- tests --shard=1/2` and `--shard=2/2`. |
| `npm test` | Run the test suite alone. Use `CHDF_REFERENCE_CASES=5000 node --test test/reference.test.ts` for the extended differential run. |
| `npm run build` | Build release ESM bundles, `.d.ts` declarations, and `dist/cli.js` into `dist/`. Pass `node tools/build.ts --verify` to verify sealed isolation and exports. |
| `npm run demo` | Serve the interactive Playground SPA (`demo/dist/`) locally at `http://127.0.0.1:4173` with `/ch-proxy` for local ClickHouse (pass `-- --open`, `-- --port`, or `-- --base /chdf`). |
| `npm run demo:build` | Build `demo/dist/` static SPA assets (pass `node demo/build.ts --standalone` to also emit `demo/dist/standalone.html`). |
| `npm run check:demo` | Build `demo/dist/` and type-check `demo/tsconfig.json` (prefix `NODE_OPTIONS=--max-old-space-size=4096` on memory-constrained hosts). |
| `npm run check:examples` | Type-check all runnable integration examples under `examples/` against built `dist/` declarations. |
| `npm run docs:build` | Regenerate `site/generated/` (including `llms.txt` / `llms-full.txt`) and build the VitePress site into `site/dist/`. |
| `npm run docs:check-links` | Verify zero broken `/play` or missing `/chdf/` base-path links across repository sources and built `site/dist/` HTML. |
| `npm pack --dry-run` | Run `prepack` (`npm run build`) and list the exact tarball contents that would be published. |
| `npm run golden` | Regenerate `dogfood/golden/` and `spec/rejections.txt` after an intentional change. |
| `npm run budgets` | Measure every row in `BUDGETS.md` across both TypeScript compilers. Pass `-- --pin` to update measured rows after an intentional change. |
| `npm run status` | Render the dogfood report against the fixture. Pass `-- --live` to fetch live repository data (`GITHUB_REPOSITORY`, `GITHUB_TOKEN`). |
| `npm run guide` | Print the output of `guide()` (all verbs, operators, laws, rules, and error codes from `spec/data/`). Pass `-- --size` to measure bundle size. |
| `node tools/data.ts --write` | Regenerate `spec/data/types.json` and `reductions.json` after contract changes, and `rules.json` after `LAWS.md` changes. |
| `npm run laws` | Run tests and print one status line per row of `LAWS.md`. Pass `-- --at M1A` to check readiness for a milestone, or `-- --pin` to update checked rows. |
| `npm run surface` | Report every contract member and whether it is implemented. |
| `npm run browsers` | Bundle and run L1, L2, and L10 builder fixtures in Node, Chromium, and Firefox. Not a gate; run and record (`-- --record`, `experiments/A4/`) when builders or namespaces change. |
| `node tools/pull.ts` | Re-pull committed catalog snapshots from embedded ClickHouse: `dogfood/catalog.json` (and its `.d.ts` types) after `dogfood/tables.ts` changes, and `fixtures/discovery.snapshot.json` after the discovery fixture changes. |
| `npm run support` | Update the README support table from `test/support.json` after downloading a `support` artifact from `nightly.yml`. See `tools/conformance.ts` for server cell execution. |
| `docker run -d --name ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -v "$PWD/tools/clickhouse/no-metric-log.xml:/etc/clickhouse-server/config.d/z_no_metric_log.xml" -p 28123:8123 clickhouse/clickhouse-server:26.8` | Start the baseline ClickHouse 26.8 server locally without `system.metric_log` (whose background merges can exhaust file descriptors in long-lived containers, #215). Run a conformance cell with `CHDF_ENGINE_URL=http://127.0.0.1:28123 CHDF_ENGINE_RESET=1 node tools/conformance.ts run --server baseline`, prefixing `CHDF_ENGINE_PROFILE=<profile>` for specific settings profiles (e.g. `min_count_to_compile_expression=0` to test JIT-compiled expressions; decision 0075 dropped `enable_analyzer=0`). Use the same env vars with `node --test test/reference.test.ts` (add `CHDF_REFERENCE_CASES=5000` for the long run), and set `NO_PROXY=127.0.0.1` if a proxy is configured. |
| `gh workflow run nightly.yml --ref <branch>` | Dispatch the conformance matrix workflow on a branch (both servers under all profiles). |
| `gh workflow run status.yml` | Regenerate the `status` issue immediately (automatically triggered only on pushes to `main` and daily, not on label or issue edits). |
| `GITHUB_REPOSITORY=DevinRB/chdf GITHUB_SHA=$(git rev-parse HEAD) NODE_USE_ENV_PROXY=1 node dogfood/report.ts --live --issue` | Manual fallback to update the `status` issue from a checkout of `main` without triggering Actions. `NODE_USE_ENV_PROXY=1` enables `HTTPS_PROXY` for Node's `fetch`. |
| `docker run -d --name chnew -e CLICKHOUSE_SKIP_USER_SETUP=1 -v "$PWD/tools/clickhouse/no-metric-log.xml:/etc/clickhouse-server/config.d/z_no_metric_log.xml" -p 28141:8123 clickhouse/clickhouse-server:latest` | Start the latest ClickHouse release alongside the baseline on port 28141. Point conformance or reference runs at it with `CHDF_ENGINE_URL=http://127.0.0.1:28141 CHDF_ENGINE_RESET=1` (plus `CHDF_ENGINE_PROFILE` as needed). |
| `CHDF_ENGINE_URL=http://127.0.0.1:28123 CHDF_ENGINE_RESET=1 node tools/reductions.ts` | Derive cells of `spec/data/reductions.json` against a server and validate each against the reference interpreter, printing discrepancies and counts. Pass `--write` to update the file. |
