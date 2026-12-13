# Fixtures

Databases and pinned expected outputs used to verify every semantic rule (spec §14). Humans own the expected values. **The owner reviewed and approved them on 2026-11-28 (decision 0044) and updated the review on 2026-11-29 (decision 0054):** `REVIEW.md` is the review sheet, and `reviewed.json` records digests of every reviewed table and case.

| File | Purpose |
| :-- | :-- |
| `market.ts` | Trade and quote fixture: 14 trades (12 named cases, 2 boundary exclusions), 10 quotes, and 4 venues. |
| `discovery.ts` | Discovery fixture: an Enum, a LowCardinality column, two CHECK constraints, an ASSUME constraint, a dictionary, and a row policy. |
| `discovery.snapshot.json` | Catalog snapshot pulled from the discovery database. Regenerated via `node tools/pull.ts`; `test/catalog.test.ts` validates it against a fresh pull. |
| `shape.ts` | Fixture types, DDL generation from declarations, and `check()`, which validates an execution source against pinned expected rows. |
| `sources.json` | Records which engines agreed with which cases and at which version. Updated via `node tools/fixtures.ts record`. |
| `REVIEW.md` | Human-readable dump of every table and case. Generated via `node tools/fixtures.ts review`. |
| `reviewed.json` | Owner review record (reviewer, date, decision reference, and digests of each reviewed table and case). Updated via `node tools/fixtures.ts reviewed` with owner approval. |

Each fixture implements `Fixture<Inputs, Query>` from the contracts. `inputs` declares the database once, generating both the typed frames and the ClickHouse DDL. Each case's `params` specifies the query chain, covered rules, and settings profiles; `expected` contains literal text rows, never computed at runtime.

## Case kinds

- **Computed** (`waits: null`). The current build can execute the chain. Every source is run and validated cell by cell against `expected`.
- **Stated** (`waits: { … }`). The chain type-checks against the contracts, but no source can execute it yet. Its expected rows are derived by hand from the spec and have not been computed by any engine. Each case records what blocks it:
  - `{ member: "roll()" }`: the builder is not yet implemented and throws `E-CAPABILITY` when called.
  - `{ lowering: "asofJoin()" }`: the builder produces a valid, hashable plan, but `sql()` throws `E-CAPABILITY` (`Compiling asofJoin()`, decision 0025), and the reference interpreter does not support the verb yet.
- **Build-only** (`waits: null` with `flatten`). The build answers the chain locally (for example, returning metadata or throwing an expected error) with no plan to send to ClickHouse or the interpreter. `flatten` converts the return value or error into text rows, and `test/fixtures.test.ts` compares them cell by cell against `expected` on every commit.

`test/fixtures.test.ts` enforces each case's recorded state: once a blocked member is implemented or `sql()` stops rejecting it, the test fails until the case is promoted to `waits: null`. A stated case cannot remain stated once it can be computed.

## Sources

A source executes a plan over a fixture's tables and returns canonical text (contracts: `CanonicalText`): instants as integer ticks, decimals at full scale, floats in shortest representation, and NULL as `null`.

```ts
import { check, fixtures, report, type Source } from "../fixtures/index.ts";

const source: Source = { name: "…", rows: (inputs, plan, question) => /* rows, or { declined: "why" } */ };
const verdict = check(source, fixtures); // agreed, disagreed, declined, waiting
assert.equal(report(source, verdict), "");
```

`check()` is the single comparison entry point. It runs each computed case under every configured profile and requires identical columns, row order, and cell text.

| Source | Where | Cadence |
| :-- | :-- | :-- |
| Embedded ClickHouse (`chdb`) | `engineSource` in `test/fixtures.ts`, called by `test/fixtures.test.ts` | Every commit |
| ClickHouse 26.8 and latest over HTTP | Same suite via the conformance matrix (`tools/conformance.ts`, [`.github/workflows/nightly.yml`](../.github/workflows/nightly.yml)) | Weekly (plus on-demand branch dispatch), under all profiles |
| Reference interpreter (issue #34, `test/reference.ts`) | `referenceSource` in `test/fixtures.ts`, called by `test/fixtures.test.ts` | Every commit |

The reference interpreter receives only `inputs.tables` (column types and canonical-text rows) and the plan parsed from canonical bytes — none of the compiler.

**Declining is not agreeing.** A source returns `{ declined: "why" }` when it cannot answer a case, and `check()` tracks declines separately from agreements. The interpreter declines cases that depend on behavior the spec leaves undecided (`UNSPECIFIED` and `INDETERMINATE` in `test/reference.ts`): currently none, since Enum sorting (`enum-order`) was settled in issue #110 (decision 0036). Both the interpreter and embedded ClickHouse decline the single case executed as a different ClickHouse user identity. `sources.json` records each decline with its reason, `REVIEW.md` summarizes them under "Where the sources stand", and `test/fixtures.test.ts` allow-lists them explicitly so any unexpected decline fails the suite.

## Changing a fixture

1. Enter the input rows and expected rows by hand. `node tools/fixtures.ts draft` prints ClickHouse's output for cross-checking, but never treat it as the source of truth.
2. Record source agreement with `node tools/fixtures.ts record --server interpreter`, `--server embedded`, and with `CHDF_ENGINE_URL` set for `baseline` and `newest`. Records reset automatically when a case changes.
3. Regenerate the review sheet with `node tools/fixtures.ts review` and inspect the diff of `REVIEW.md`.
4. `fixtures/` is a CODEOWNERS path; pull requests require owner approval.
5. Modifying any reviewed table or case (columns, rows, constraints, chain, identity, settings, or expected rows) fails `test/fixtures.test.ts` until re-reviewed. After owner approval, run `node tools/fixtures.ts reviewed --by @DevinRB --on <date> --decision <number>` to record the new digests alongside the decision record. Newly added tables or cases do not fail tests, but are marked unreviewed in `REVIEW.md` and do not count as fixture evidence until reviewed.

When a check fails, fix the code — never weaken the fixture (spec §14).

## Design choices

The spec names the trade and quote fixture ("12 named trades plus 2 boundary exclusions", "v0.2's lab") and lists what the discovery database contains, without specifying exact rows. Every row here was chosen explicitly and approved by the owner during the 2026-11-28 review (decision 0044):

1. **Trade rows.** Symbols, timestamps, prices, quantities, fees, venues, and trade names; each trade is named for the as-of case it tests.
2. **Boundary exclusions.** Trades that must match no quote, positioned one tick outside the boundary: `before_first_quote` sits 1 ns before the first quote for its symbol, and `stale` sits 1 ns past the tolerance window. Under `allowExact: false`, `exact_first` is unmatched as well.
3. **2 s tolerance.** Matches the contracts example. No quote sits at exactly 2 s old because the spec does not specify whether `tolerance` is inclusive.
4. **`DateTime64(9, 'UTC')` timestamps.** Satisfies the "sub-millisecond" requirement while placing every tick above 2^53.
5. **Duplicate quote keys and large sequences.** The duplicate `(symbol, time, sequence)` and the sequence above 2^53 live in `quotes` (the right side of the as-of join, where S20 deduplicates). Duplicate rows sort identically across all columns so the S10 tie-break does not depend on unspecified column ordering.
6. **`venues` table.** Added beyond the spec's minimum list so join rules S6, S8, and S9 have a right-hand table with a NULL key, an unused key, and a colliding column name.
7. **Signed quantities and exact binary-fraction fees.** Quantities include zero and negative values; fees use binary fractions with NULLs and one NaN so float sums are exact in any order and compare as text without tolerance.
8. **Discovery rows and policies.** Uses identity `chdf_fixture_eu` (no password) plus a second row policy granting access to all other users (otherwise a single ClickHouse row policy hides all rows from unnamed users).
9. **Case-specific assumptions.** Each case lists its own assumptions under *Chosen* in `REVIEW.md` (decimal scale over integers, absent empty buckets, bucket label precision, Enum ordering, and whether `ASSUME` constraints surface as domains).

## Representation notes

`expected` stores tabular text rows. Four discovery-fixture assertions from spec §14 are non-tabular and are flattened as documented in each case:

- value-list completeness (`ValueList.complete`): repeated in a `complete` column on each row;
- domain standing and source (`Domain.list`): one row per value;
- expected errors (`E-VALUE` citing a snapshot date): one row with `code` and `names`;
- observed-list timestamps (when read and as whom): omitted because wall-clock time is not a pinned value.

The stale-snapshot case supplies plain facts (`inputs.facts`: pull date and prior column type) and patches them onto `discovery.snapshot.json` since the spec defines no separate stale snapshot. Float tolerance (spec §14: "compared with a stated tolerance") has no schema field either, as no case here requires one.
