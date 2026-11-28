# Fixtures

The databases every semantic rule is checked against (spec §14): tables, rows and expected rows, as text in this directory. People own the expected values. **The owner read them on 2026-11-28 and approved them** (decision 0044): `REVIEW.md` is the sheet they were read from, and `reviewed.json` holds every table and case as it was read.

| File | Is |
| :-- | :-- |
| `market.ts` | The trade and quote fixture: 14 trades (12 named, 2 boundary exclusions), 10 quotes, 4 venues |
| `discovery.ts` | The discovery fixture: an Enum, a LowCardinality column, two CHECKs, an ASSUME, a dictionary, a row policy |
| `discovery.snapshot.json` | The catalog snapshot of the discovery database, pulled from the engine its declaration creates. Written by `node tools/pull.ts`; `test/catalog.test.ts` holds it to a fresh pull |
| `shape.ts` | What a fixture is made of, the DDL from a declaration, and `check`, which compares a source with the pinned rows |
| `sources.json` | Which engine agreed with which case, at which version. Written by `node tools/fixtures.ts record` |
| `REVIEW.md` | Every table and every case, for a person to read. Written by `node tools/fixtures.ts review` |
| `reviewed.json` | The owner's review: who read the fixtures, on which day, the decision record that quotes them, and a digest of each table and case as it was read. Written by `node tools/fixtures.ts reviewed`, on the owner's word |

A fixture is a `Fixture<Inputs, Query>` of the contracts. `inputs` is a database, declared once: the frames the cases are written against and the DDL the engine is loaded with both come from it. A case's `params` is the question (its chain, the rules it is here for, the settings it must not depend on) and its `expected` is literal text. Nothing computes an expected row at run time.

## Two kinds of case

- **Computed** (`waits: null`). The build can answer the chain. Every source is asked and held to every cell.
- **Stated** (`waits: { … }`). The chain type-checks against the contracts and no source can answer it. Its rows are what the spec's rule gives, worked out by hand, and **no source has computed them**. It waits for one of two things, and the case records which:
  - `{ member: "roll()" }`: the member refuses when it is called, so the chain builds no plan.
  - `{ lowering: "asofJoin()" }`: the chain builds a plan, which hashes and loads like any other, and `sql()` refuses it as "Compiling asofJoin()" (decision 0025). The reference interpreter does not know the verb either.

- **Computed by the build alone** (`waits: null` and a `flatten`). The build can answer the chain and the answer is not a table: an error, today. There is no plan to hand an engine or the interpreter, so no source is asked and none is recorded. `flatten` turns what the chain returns or throws into rows as the case says, and `test/fixtures.test.ts` holds those rows to `expected`, cell by cell, on every commit.

  `test/fixtures.test.ts` holds each case to what it records. When a member is built the test fails until the case is restated; when `sql()` stops refusing, it fails until the case is moved to `waits: null`, and from then on it is compared like any other. A stated case cannot stay stated once it can be computed.

## Sources

A source answers a plan over a fixture's tables in canonical text (contracts: `CanonicalText`): instants as ticks, decimals at their scale, floats in shortest form, NULL as null.

```ts
import { check, fixtures, report, type Source } from "../fixtures/index.ts";

const source: Source = { name: "…", rows: (inputs, plan, question) => /* rows, or { declined: "why" } */ };
const verdict = check(source, fixtures); // agreed, disagreed, declined, waiting
assert.equal(report(source, verdict), "");
```

`check` is the one place a source is compared. It asks each computed case under each of its profiles and wants the same rows, in the same order, with the same columns and the same text in each cell.

| Source | Where | State |
| :-- | :-- | :-- |
| The embedded engine | `engineSource` in `test/fixtures.ts`, called by `test/fixtures.test.ts` | On every commit |
| ClickHouse 26.8 and the newest release, over HTTP | The same test, in the nightly matrix (`tools/conformance.ts`) | Each night, under each profile |
| The reference interpreter (issue #34, `test/reference.ts`) | `referenceSource` in `test/fixtures.ts`, called by `test/fixtures.test.ts` | On every commit |

The interpreter is the second caller of `check`. It is given `inputs.tables` (column types and rows, as canonical text) and the plan parsed from its canonical bytes, and nothing of the compiler.

**A source that declines has not agreed.** A source answers `{ declined: "why" }` when it cannot or will not answer, and `check` reports it apart from agreement. The interpreter declines a case in which it meets something it holds the spec not to decide (`UNSPECIFIED` and `INDETERMINATE` in `test/reference.ts`), and names it: none today, since the two cases it declined as `enum-order`, sorting by an Enum, are decided (issue #110, decision 0036). It and the embedded engine decline the one case asked as another identity. `sources.json` records each decline with its reason, `REVIEW.md` lists them under "Where the sources stand", and the test names them one by one, so a new decline fails it.

## Changing a fixture

1. Type the rows and the expected rows in by hand. `node tools/fixtures.ts draft` prints what the engine answers, to read your rows against. It is a draft, never the pin.
2. `node tools/fixtures.ts record --server interpreter`, `--server embedded`, and the same with `CHDF_ENGINE_URL` set for `baseline` and `newest`. A record is dropped when its case changes.
3. `node tools/fixtures.ts review`, and read the diff of `REVIEW.md`.
4. `fixtures/` is a code-owner path: the pull request waits for the owner.
5. A table or a case the owner has read fails `test/fixtures.test.ts` once it is no longer as it was read: its columns, rows or constraints, or its chain as written, who asks it, its settings or its expected rows. When the owner has read it again, `node tools/fixtures.ts reviewed --by @DevinRB --on <date> --decision <number>` records that, with the decision record that quotes the owner. A table or a case added since the review does not fail: the sheet shows it as not read, and it is not fixture evidence until it is.

When a check fails, the code changes, never the fixture (spec §14).

## What was chosen

The spec names the trade and quote fixture ("12 named trades plus 2 boundary exclusions", "v0.2's lab") and lists what the discovery database contains. It gives no row of either, and the lab it refers to is not in this repository. So every row here was chosen. The owner approved each of these with the review of 2026-11-28 (decision 0044):

1. **The rows.** Symbols, times, prices, quantities, fees, venues and the trades' names. Each trade is named for the as-of case it shows.
2. **What a boundary exclusion is.** A trade no quote may be matched to, one tick outside: `before_first_quote` is a nanosecond before the first quote of its symbol, and `stale` is a nanosecond past the tolerance. Under `allowExact: false` a third trade, `exact_first`, is unmatched as well.
3. **The tolerance is 2 s**, the value in the contracts' example. A quote exactly 2 s old is in no case, because the spec does not say whether `tolerance` is inclusive.
4. **Times are `DateTime64(9, 'UTC')`.** "Sub-millisecond" would be met by microseconds; nanoseconds also put every tick past 2^53.
5. **The duplicate `(symbol, time, sequence)` and the sequence above 2^53 are quotes**, the right side of the as-of join, where S20 de-duplicates. The duplicate rows are ordered the same way in every column, so the pick S10 calls deterministic does not depend on a column order the spec does not give.
6. **A `venues` table**, which the spec does not ask for, so that the join rules S6, S8 and S9 have a right side with a NULL key, an unused key and a clashing column name.
7. **Quantities are signed**, with one zero and one negative, and **fees are binary fractions**, with NULLs and one NaN. Float sums are therefore exact in any order and are compared as text, with no tolerance.
8. **The discovery rows**, the identity's name (`chdf_fixture_eu`, no password), and a second policy that opens the table to every other identity: on the server a table with one policy shows nothing to anyone the policies do not name.
9. Each case lists under *Chosen* in `REVIEW.md` what its own answer assumes: the scale of a decimal over an integer, absent empty buckets, the precision of a bucket label, the order of an Enum, whether an ASSUME is shown as a domain.

## What the `Fixture` type has no place for

`expected` is rows of text. Four things spec §14 asks of the discovery fixture are not rows, and are flattened as each case says:

- whether a value list is complete (`ValueList.complete`): a `complete` column repeated on each row;
- the standing and source of a domain (`Domain.list`): one row per value;
- an error (`E-VALUE` naming a snapshot's date): one row of `code` and `names`;
- the stamp of an observed list (when it was read, and as whom) has no case at all: the time is not a pinned value.

The stale snapshot is given as plain facts (`inputs.facts`): the day it was pulled and the type one column had then. The case builds its `CatalogSnapshot` from the snapshot pulled of the database as it is (`discovery.snapshot.json`) with those facts in place, since the spec gives no stale snapshot of its own. A float tolerance (spec §14: "compared with a stated tolerance") has no field either; no case here needs one.
