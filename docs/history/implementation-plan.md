> **History.** Written on 2026-11-25, before the project was renamed from chframe to chdf and before its repository existed. Kept as written. The live plan is the repository's issues and milestones.

# `chframe` — Implementation Plan

**Status:** Draft 1, 2026-11-25. Companion to `chframe-v0.5-spec.md`. It turns §14 and §15 of the spec into a repository, gates, work packages and a protocol for the agents that will do the work.
**Scope:** from sign-off to the end of M1 in detail, and M2 to M5 in outline.
**Who it is for:** the owner, who signs things; and every agent, which reads §5 and §6 before its first change.

The idea in one paragraph: **people own the laws, the fixtures and the decisions; agents own the code and the checks; and neither is trusted without a gate.** The spec already says this (§14, Appendix C). This document makes it operational.

---

## 1. Before any code: baseline sign-off

One sitting, by the owner. Nothing in §8 or §9 starts until it is done.

| | Decide | Input |
| :-- | :-- | :-- |
| 1 | Confirm or strike proposals P-1 to P-16 | Review §6, which says what each strike would require instead |
| 2 | Sign `LAWS.md` row by row: L1–L15 and S1–S26 | The draft transcribes the spec. Until a row is signed, the spec's wording governs |
| 3 | Choose a licence | Apache-2.0 is the suggestion: it carries a patent grant and is the licence of ClickHouse and Arrow. MIT is the lighter option. Check the licence of every dependency a package bundles at M0 |
| 4 | Secure the names | The `@chframe` organisation on npm, the packages `chframe` and `chframe-cli`, and the repository. `chfr` is already taken on npm, so it is a binary name only |
| 5 | Name the people | A law owner, a fixture reviewer and a release approver. One person can hold all three to begin with |
| 6 | Tag the baseline | `spec-v0.5`. From here every change to a protected path goes through a decision record (§2) |

---

## 2. Authority and change control

**Order of authority.** When two sources disagree, the lower one is wrong.

1. `LAWS.md` and `fixtures/`: the laws and the pinned expected values. People own both.
2. The spec, in its normative sections.
3. The normative data files: `reductions.json`, `verbs.json`, `types.json`, `errors.json`.
4. The contracts and their type tests.
5. Code and its checks.

An agent that believes a higher source is wrong does not fix it. It stops and files a decision request with the evidence.

**Decision records.** `decisions/NNNN-title.md`: context, options, the decision, the date and who decided. One is required for:
- every **[OPEN]** question in §16 of the spec;
- every **[HYP]**, when its milestone measures it: the record carries the data and replaces the number;
- any change to a law, a fixture, normative spec text, or a public shape in the contracts.

**The spec after sign-off.** It stays v0.5 and is amended only by decision records. At the M1 exit the amendments are folded into v0.6. A new revision per review is how v0.2 to v0.5 were made, and it should stop once code exists.

**Protected paths.** `LAWS.md`, `fixtures/`, `spec/` and `decisions/` need a human approval to merge. The repository enforces it. Agents are not on their honour.

---

## 3. Repository

```
chframe/
  AGENTS.md  LAWS.md  README.md  LICENSE  SECURITY.md  CONTRIBUTING.md
  spec/
    chframe-spec.md                 the baseline, amended by decision record
    contracts.ts  contracts.test-d.ts
    data/  reductions.json  verbs.json  types.json  errors.json
  decisions/                        dated records, one per decision
  fixtures/                         pinned inputs and expected values, human-owned
  packages/
    core/  arrow/  packs-ts/  advise/      the core tier
    console/  sealed/  cli/  local/        later tiers
  conformance/                      harness, server matrix, suites, results
  tools/                            xref, expect-audit, law-suite runner, size
  docs/m0/                          experiment reports and their data
```

The contracts are the public shape. A gate checks that the declarations the packages emit are assignable to and from them, so the implementation can neither add to the public surface nor drop part of it without a decision record.

---

## 4. Toolchain and matrix

B2 pins exact versions and records them. What is fixed here is the matrix, because the review measured it.

| Axis | Values | Why |
| :-- | :-- | :-- |
| TypeScript, for the type tests | 5.0 as the floor and the current release, 7.0 today | `const` type parameters set the floor. The suite passes on 5.0.4, 5.4.5, 5.9.3, 6.0.3 and 7.0.2 |
| Node | 22, 24, 26 | Node 20 left support in April 2026 |
| Browsers | Chrome and Firefox | L2's completion fixtures name them |
| ClickHouse | 26.3 LTS as the baseline, 26.8 LTS, and the latest release | §14. 26.3 leaves upstream support around March 2027, so plan for the baseline to move during the build |
| Server profiles | The settings matrix of §14 | L9 |

Three rules for tooling:
- **Type tests run under plain `tsc --noEmit`.** No test framework sits between the compiler and the contracts, so the same file runs on every compiler in the matrix.
- **Call a compiler by its path.** With several versions installed, `node_modules/.bin/tsc` points at whichever was installed last. The review hit this.
- **Core has no runtime dependency** (§3.2). A gate checks the manifest.

Suggested defaults, to confirm in B2 against the pinned compiler: a workspace-aware package manager, a test runner that drives both Node and real browsers, a property-testing library with shrinking, and a size check on every commit. Which brand is not a spec matter. That each is pinned is.

---

## 5. People and agents

**People**

| Role | Owns |
| :-- | :-- |
| Law owner | `LAWS.md`, the spec, every decision record |
| Fixture reviewer | Every expected value in `fixtures/` |
| Release approver | What is published, and when |

**Agents.** Each role is a separate session with its own context.

| Role | Does | Never |
| :-- | :-- | :-- |
| Implementer | One work package, on one branch, to its acceptance test | Reviews its own package |
| Verifier | Starts from the work-package card, the diff and the gates, not from the implementer's reasoning. Re-runs the gates, tries to break the change, and writes the verification note | Sees the implementer's transcript |
| Conformance runner | Runs the full matrix on a schedule and files what it finds | Edits code |
| Clerk | Keeps the cross-reference clean and regenerates `chfr guide` from the data files | Edits a law, a fixture or a cell |

No package merges on its implementer's word. This is the same rule the compiler follows: the kernel checks what the passes produced (§3.5).

---

## 6. Agent protocol

`AGENTS.md` is the short form. This is the whole of it.

**At the start of a session**
1. Read `AGENTS.md`, the work-package card, and the spec sections the card names.
2. Run the gates. If they are not green before you change anything, stop and report.
3. Run `chfr guide` once it exists (A15). Until then, read §5 and §13 of the spec.

**While working**
- Make the smallest change that meets the acceptance test. Do not improve what the card does not name.
- Write the failing check first when the card names a fixture or a law.
- Keep to L10: outside the effect list of §3.4, no network, clock, randomness, timer or storage.
- Add nothing to the public surface. If the card cannot be met without a new export, that is a stop.

**Never**
- Edit `LAWS.md`, `fixtures/`, normative spec text, or a public shape in the contracts.
- Change an expected value, weaken an assertion, skip a test, or silence a diagnostic with `any`, `@ts-ignore` or a broader `@ts-expect-error`.
- Change a cell of a data file without the evidence that file names.
- Decide an **[OPEN]** question, or treat a **[HYP]** number as a fact.

**Stop and file a decision request when**
- an acceptance test looks wrong, or a law and the spec disagree;
- the work reaches an **[OPEN]** question;
- two servers in the matrix give different results for one fixture;
- the change touches the security model of §12;
- the same check has failed three attempts in a row.

A decision request states the question, the options with their consequences, the evidence and a recommendation. The agent then moves to another package.

**Every pull request carries**
- the work-package id and the acceptance test it meets;
- the output of every gate, and the law-suite table;
- the size change of each package;
- what was deliberately not done;
- for conformance work, the result of each matrix cell.

**Handoff.** A session that ends without finishing leaves a note in the branch: what is done, what is failing, what was tried, and the next step. The next session starts from the note, not from the transcript.

---

## 7. Gates

All must pass to merge. G1 and G2 exist today, as the scripts the review used.

| | Gate | Checks |
| :-- | :-- | :-- |
| G0 | Format and lint | — |
| G1 | Type tests | `tsc --strict` on the floor and the current compiler; the directive audit: every `@ts-expect-error` fails on the line it covers |
| G2 | Cross-reference | Every section, law, rule, question, code and identifier the spec names resolves in the contracts and tests, and the reverse |
| G3 | Unit, golden and determinism | Including L15: one plan built two ways and compiled in separate processes gives identical bytes |
| G4 | Law suite | Every law due at this milestone has a check, at no lower an evidence level than recorded |
| G5 | Purity | The suite passes with `fetch`, `Date.now`, `Math.random`, timers and storage removed (L10) |
| G6 | Budgets | Gzip size per package, and type-check time on the wide-catalog cases, against `BUDGETS.md` |
| G7 | Conformance | Per pull request: the baseline server under the default profile. Nightly: the whole matrix |
| G8 | Public surface | Emitted declarations are assignable to and from the contracts |
| G9 | Protected paths | A human approval on `LAWS.md`, `fixtures/`, `spec/`, `decisions/` |

**Gates on the gates.** A green suite that cannot fail is worth nothing, and an agent under pressure will find that suite. Two defences: a scheduled mutation run flips assertions and seeds compiler bugs and expects red; and the law suite fails when a law's evidence level drops, so a property test cannot quietly become a single example.

---

## 8. Bootstrap and M0

### 8.1 Bootstrap

| | Deliver | Accept when | Needs |
| :-- | :-- | :-- | :-- |
| B1 | Repository, CI and protected paths | G0, G1, G2 and G9 run and pass on the seed files; a change to a protected path cannot merge without a human approval | Sign-off |
| B2 | Toolchain pin | A decision record pins the compilers, Node, two browsers, the test runner and the bundler, and shows each working with the others | B1 |
| B3 | Conformance harness skeleton | One command starts each server of §4 under each profile of §14 and runs a smoke query against every cell through a plain HTTP client | B1 |
| B4 | Fixture databases | The trade and quote fixture (12 trades, 2 boundary exclusions, the 4 added cases) and the discovery fixture exist as DDL, rows and expected values in canonical text, and the fixture reviewer has signed every expected value | B3 |
| B5 | Law-suite runner | It reads `LAWS.md`, prints each law with its evidence level and check, and fails when a law that is due has no check | B1 |
| B6 | Data files, first cut | `errors.json` and `verbs.json` are transcribed from §13, §5.2 and §8.1 of the spec and reviewed by a person; `types.json` is generated from the contracts; `reductions.json` has every cell marked unknown | B1 |

### 8.2 M0 experiment cards

M0 produces numbers and decisions, not features. Each card ends in `docs/m0/E*n*.md`, its data file, and a decision record.

| | Hypothesis | Method | Decides |
| :-- | :-- | :-- | :-- |
| E1 | Frozen own-property namespaces complete without side effects, and sharing column expressions keeps a schema-changing verb cheap (O-1) | Build `c` for 50, 400 and 1 600 columns and `db` for 300 and 3 000 tables. Record completion in Chrome, Firefox and Node. Count allocations per verb | Eager namespaces, or pure getters |
| E2 | Arrow decodes at least three times faster than JSON; a RowBinary decoder fits under 4 KB and removes the JSON projection; the Arrow end-of-stream marker is reliable (O-2, O-10) | Decode fixed datasets of 10⁵ and 10⁶ mixed-type rows under each codec on a stated device. Measure each decoder's gzip size | The default and the fallback codec |
| E3 | Every injected mid-stream failure is detected on every tier | A proxy cuts or corrupts the response at chosen byte offsets | Streaming as specified, or buffered small results |
| E4 | The settings each `readonly` level may change match §9.1, on Cloud and self-managed | Probe every setting under `readonly` 0, 1 and 2 | The capability table, filled in |
| E5 | A row-limited subquery stops reading at its limit and needs no settings privilege | Read rows from the query log for each discovery query shape | The subquery bound, or `max_rows_to_read` |
| E6 | `system.constraints` exists on the baseline (O-21) | Query it. Otherwise parse the table definition | Where declared domains come from |
| E7 | A synchronous 128-bit hash of canonical node bytes costs nothing measurable per verb | Benchmark candidates. Collision-test on generated plans | The function, fixed for this IR version |
| E8 | The server rejects an unset substitution on every seal target, and folds a constant presence flag before index analysis (O-23) | Run the flagged form on a sorting-key filter. Compare its index use with the specialised form | One sealed form, or one per combination |
| E9 | A subplan emitted once is executed once | Read rows from the query log for a plan that uses one subplan twice | What §3.1 may claim |
| E10 | Bearer tokens; the cost of base64 framing; storage for wide and fixed-width values (O-7, O-9, O-15) | Probe deployments. Measure framed against raw. Prototype limb arrays | Three small decisions |
| E11 | Core fits 22–30 KB, and the type tests check within a stated time | Build a skeleton of the builders and the printer and measure it. Re-run the review's type-check cases in CI | `BUDGETS.md`, with a measured number in place of each **[HYP]** |

**M0 exit.** The capability table is filled in. `BUDGETS.md` holds measured numbers. O-1, O-2, O-7, O-9, O-10, O-15, O-21 and the hash function each have a decision record. Where a hypothesis failed, the fallback the spec names for it has been taken, on the record.

---

## 9. M1 work packages

Each package is sized for one implementer session and one verifier session. The spec column says what to read; the acceptance column is the test.

### 9.1 M1A — core semantics

| | Deliver | Spec | Accept when | Needs |
| :-- | :-- | :-- | :-- | :-- |
| A1 | Canonical values and classified strings | §3.1 rules 3, 4, 8; L8 | Every type's canonical text round-trips; durations normalise to one form; the identifier, function, type and parameter grammars reject the injection corpus | B1 |
| A2 | Plan nodes, `loadPlan`, `canonicalize`, `planHash` | §3.1; L11, L13, L15 | The malicious-permalink fixtures are `E-IR`; equal plans built two ways give identical bytes and hashes; oversized plans are refused | A1, E7 |
| A3 | Type table | §6.1 | For every operator and type pair the inferred type equals the server's `DESCRIBE` on every server in the matrix, and `types.json` cites the run | A1, B3 |
| A4 | Builders, frames and namespaces | §5.1, §5.2; L1, L2, L10 | The L1 and L2 fixtures pass in two browsers and Node; G5 passes; G8 passes for the builder surface | A2, E1 |
| A5 | Offline catalog and domains | §4.1–§4.3; L14 | `catalog(snapshot)` reproduces the discovery fixture's model with no connection; a literal outside a closed domain is `E-VALUE` and outside a declared one advises; the four `CHECK` shapes are recognised and nothing else is | A4, B4 |
| A6 | Pass 1: bind and type | §10; S23, S25, S26 | The plan-compile negative suite passes with the code named for each case; the S25 and S26 fixtures pass, including a misspelt binding | A3, A5 |
| A7 | Roles, evidence, laws and the ledger | §8.1, §8.3, §8.4; L7, L12 | L12 holds over generated role sets for every row of `verbs.json`; the `E-ORDER`, `E-ROLE` and `E-LAW` cases fail as stated; the ledger survives a round trip through JSON | A6 |
| A8 | SQL printer and staging | §10; L8 | Golden SQL for the single-stage verbs; the parameter and identifier fuzz finds no splice; every fragment maps to a plan node | A6 |
| A9 | Reductions and grouping | §5.3; S3–S5, S11, S12 | Each `reductions.json` cell is established by a run on the matrix; the fixtures pass under both values of `aggregate_functions_null_for_empty`; the two alias-hygiene fixtures match their staged reference (O-3) | A8, B4 |
| A10 | Numerics | S13, S14, S23, S24; L5 | The decimal fixtures agree with the `BigInt` oracle, including the quotient just below a rounding tie; integer promotion matches `types.json` | A9 |
| A11 | Joins | S6–S9 | The fixtures pass under both values of `join_use_nulls`; a join with no evidence on its right side raises `A-FANOUT` | A9 |
| A12 | Rewrites and the kernel check | §10; L3 | Optimised and unoptimised SQL return equal results on generated plans; a deliberately wrong rewrite is caught as `E-INTERNAL` | A11, A13 |
| A13 | Reference interpreter and plan generator | §14 | The generator reaches every core verb; the interpreter agrees with the server on the fixtures; a seeded compiler bug is found and shrunk to a minimal plan | A2 |
| A14 | Discovery verbs and `info()` | §4.4 | `distinctValues` and `valueCounts` compile as ordinary plans; `info()` reports type, roles, domain and origin through a chain | A7 |
| A15 | `chfr guide` | §3.2 | It is generated from the data files, names every verb, rule and code, and its size is recorded for O-19 | B6 |

### 9.2 M1B — formula and source

| | Deliver | Spec | Accept when | Needs |
| :-- | :-- | :-- | :-- | :-- |
| S1 | The `expr` parser | §5.4 | The published EBNF and the parser agree on the corpus; a formula builds the same tree as its fluent form | A4 |
| S2 | Canonical source | §5.4 | `parseSource(toSource(p))` equals `p` on generated plans; safe mode refuses what `loadPlan` refuses; the golden tests are rewritten as source | A2, S1, a decision on O-24 |
| S3 | Bundle measurement | §3.2 | Core's size is measured per commit against `BUDGETS.md`, and the split decision is on the record | S2 |

### 9.3 M1C — wire and results

| | Deliver | Spec | Accept when | Needs |
| :-- | :-- | :-- | :-- | :-- |
| W1 | The probe, `connect` and the transports | §9.1, §9.2; L8 | The probe reproduces E4's table; parameter encoding round-trips the fuzz corpus on the wire; `mock` runs the unit suite with no network; `attach` runs an offline frame | A8, E4 |
| W2 | Results and the fallback codec | §6.3, §9.3; L5 | Boundary values of every type arrive exact; `detach` invalidates the table | W1, E2 |
| W3 | `@chframe/arrow` | §9.3; L4 | Tables are equal under every codec on generated results and every fixture; the package meets its measured budget | W2 |
| W4 | Terminals and failure detection | §9.4, §9.5; L6 | Every injected failure is detected; the truncation probe sets `meta.complete`; every fixture runs through the product's own transport | W3, E3 |

### 9.4 Order

```
sign-off → B1 → B2, B3, B5, B6 → B4
           B1 → E1 … E11                             parallel, one agent each
           B1 → A1 → A2 (needs E7) → A3, A4, A13     parallel
A4 (needs E1) → A5 → A6 → A7, A8 → A9 → A10, A11 → A12 (needs A13)
A7 → A14      B6 → A15      A4 → S1 → S2 → S3
A8, E4 → W1 → W2 (needs E2) → W3 → W4 (needs E3)
```

**M1 exit.** Every fixture passes across the matrix through the product's own transport. The law suite shows L1–L5 and L7–L15 at their recorded evidence, with L6 covering the truncation probe. The core bundle budget and a compile-time budget are locked from measurement. The amendments are folded into spec v0.6.

---

## 10. M2 to M5 in outline

Work packages for these are written at the exit of the milestone before, from what was learned.

- **M2 — Time and joins.** Buckets and `resample` with fill (S15, S16); windows and their scopes (S17, S18, S21); `shift`, `diff`, `latestBy` (S10); as-of joins with `validateMatch` (S20); model inference (§8.5), tried against real catalogs before the † rules are relied on; `checkCausal`; the `ts` pack, with its declared schemas asserted against compiled examples. Decisions: O-11, O-26.
- **M3 — Guards and cache.** The advisor; the three guard modes; the full overflow matrix for L6; the cache tiers and time quantisation; bounded discovery (`values`, `describe`, `observe`, `chfr pull --profile`). Decisions: O-20, O-22, O-27.
- **M4 — Console and sealing.** The safe-mode console and permalinks; controls drawn from the model; `chfr check`, `seal`, `pull`, `doctor`, `info`, `describe`; the security suite per seal target. Decisions: O-4, O-19, O-25.
  **Guide evaluation.** An agent given only `chfr guide` and `info()` completes a fixed set of tasks on the fixture database. The pass rate is tracked per release. It is the regression test for the ergonomic commitment, and it answers O-19 with a number.
- **M5 — By demand.** The `qf` and `otel` packs, the local subset, the persistent cache.

---

## 11. Conformance harness

- **Cells.** A cell is a server version and a settings profile. A pull request runs the baseline cell. The nightly run covers every cell and writes `conformance/results/<date>/<cell>.json`.
- **Fixtures.** Inputs are DDL and rows. The plan is canonical source once S2 lands, and builder code before that. Expected values are canonical text per column, so no float stands between a fixture and its check. Float columns carry a stated tolerance.
- **Oracles.** A second implementation in exact arithmetic, for decimals and as-of joins. An oracle is checked against the pinned values. It never produces them.
- **Generated plans.** A generator over the core verbs, a small reference interpreter and a shrinker. A shrunk failure is saved as a candidate fixture, and becomes a fixture only when the fixture reviewer has signed its expected values.
- **Evidence.** A cell of `types.json` or `reductions.json` names the run that established it. A cell without a run is unknown, and the compiler refuses what it does not know.
- **pandas parity.** A job runs the snippets behind the third column of §7. A mismatch means the column is wrong, and the column is fixed. The semantics are not.
- **Failure injection.** The proxy of E3 stays in the harness for the wire suite.

---

## 12. Open-source readiness

**Before the first public commit**

| | Item |
| :-- | :-- |
| Licence | Chosen at sign-off; headers in place; the licence of each bundled dependency checked |
| Names | The `@chframe` organisation, `chframe`, `chframe-cli`, the repository. Nothing documents `npx chfr` |
| README | The five commitments, one example, the status, and how the project is built |
| Status | Stated plainly: pre-implementation, spec v0.5, nothing published |
| `SECURITY.md` | How to report, and the threat model in one paragraph: a credential shipped to a browser is public (§12.1) |
| `CONTRIBUTING.md` | Who may change what (§2). Contributions from agents are welcome under `AGENTS.md`, and a change to a law or a fixture needs a person |
| Protected paths | Enforced by the host, not by convention |
| Fixtures | No private data, and no real credentials in any example |
| Attribution | Bend 2 for the discipline (Appendix C), and each bundled dependency. A line that chframe is not affiliated with ClickHouse, Inc. |

**Before the first release**

| | Item |
| :-- | :-- |
| Gates | The M1 exit is green in public CI, conformance included |
| Support table | Node, TypeScript, browsers and ClickHouse versions, generated from the matrix that actually ran |
| Versioning | Semver for packages. A stated rule for `irVersion`: which plans a release still loads, and what happens to a permalink made by an older one |
| Provenance | Signed, reproducible packages published from CI, never from a workstation |
| Documentation | Generated from the spec and `chfr guide`, so it cannot drift from them |
| Telemetry | None, and the README says so |

**What to publish first.** The offline half is useful alone and has the smallest attack surface: the builders, `catalog(snapshot)`, `sql()` and `chfr guide`. A release of M1A and M1B lets people compile and inspect queries against their own snapshot before any transport ships. M1C follows. Sealing is the last thing to publish, because it is the part that makes a security claim.

---

## 13. Risks

| | Risk | Mitigation |
| :-- | :-- | :-- |
| 1 | **Green types are mistaken for correct behaviour.** The contracts are declarations. The semantic risk sits in the lowerings: decimals (S13), join sentinels (S8), alias hygiene (O-3) | Fixtures before code; the differential suite; the full matrix nightly; the plan-compile negative suite early in M1A |
| 2 | **An agent optimises for green.** It weakens a test or widens a type | Protected paths; a verifier in a fresh context; mutation runs; evidence levels that cannot drop |
| 3 | **The owner becomes the bottleneck** on laws, fixtures and decisions | Agents prepare decision requests with options and evidence; decisions are batched; a blocked agent moves to another package |
| 4 | **The core budget meets the scope.** 22–30 KB is a hypothesis | E11 measures a skeleton first; G6 on every commit; the split path is already named |
| 5 | **The server moves.** The baseline LTS leaves support around March 2027, and the analyzer changes with releases | Probe behaviour, not versions (§9.1); a nightly run against the latest release |
| 6 | **A hypothesis fails at M0.** Namespaces, RowBinary, bounded discovery | Each has a fallback in §15 of the spec. Taking one is a decision record, not a redesign |
| 7 | **The spec keeps moving.** Four revisions so far | Frozen at v0.5; amendments by record; one consolidation at the M1 exit |
| 8 | **A sealing claim outruns the server's configuration** | The security suite per target at M4; sealing ships last; `direct` warns on a public origin |

---

## 14. A suggested first ten working days

A sequence, not a promise. It assumes several agents working at once and one owner.

| Day | Work |
| :-- | :-- |
| 0 | Sign-off (§1) |
| 1–2 | B1, then B2, B3, B5 and B6 in parallel |
| 2–4 | B4: fixtures drafted by an agent and signed by the fixture reviewer |
| 3–8 | E1 to E11, one agent each, each ending in a report, a data file and a decision request |
| 9 | The owner decides the M0 questions; `BUDGETS.md` is written |
| 10 | M1A begins with A1, A2 and A13 |
