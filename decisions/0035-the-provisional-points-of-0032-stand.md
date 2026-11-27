# 0035: The three provisional points of decision 0032 stand, by the owner's ruling on issue #139

2026-11-27 · accepted · issue #139 · the owner's decision

**Context.** Decision 0032 built the six rulings of issue #125. Building them needed three readings that the approved text did not settle and that change something a user can see. The record marked each **provisional**, the maintainer's and the owner's to confirm or change, and issue #139 asked. The report of that work put them first, as one item: where a `not` is written, one parameter beside two time columns that differ only in zone, and a `DateTime64` value held to the years 1 to 9999. The owner answered in the working session of 2026-11-27 with the words "Yes to 1 and 2", of which this is the 1.

**Decision.** The three stand as built, and are the owner's rulings.

| | Ruling | Where it is written, and what holds it |
| :-- | :-- | :-- |
| 1 | **A `not` is written on the criterion, and no flag stands under one.** A `not` over a predicate that mentions a parameter left for later is written on its criteria: `(flag = 0 OR (NOT c))` beside an `and`, and `(flag = 1 AND (NOT c))` beside an `or`. Under it an `and` is the `or` of its negated operands and an `or` the `and` of them, each with the guard it takes where it stands. A `not` over a predicate with no such parameter is written as it stands | Spec §10, pass 3, and §16 under "Presence flags for every predicate". The S26 fixtures and the drawn trees of `test/engine.test.ts`; the spellings in `test/bind.test.ts` |
| 2 | **One untyped parameter may stand beside two time columns that differ in zone alone.** Its type is the columns' precision in UTC, so the two uses have one type. Beside two precisions it is `E-TYPE`, and the message names the columns' own types | Spec §7, S25. `test/sql.test.ts`, "S15 [fixture]: an instant is exact ticks, and travels as text in UTC, in a slot typed in UTC" |
| 3 | **A `DateTime64` literal or bound value is held to the years 1 to 9999**, as well as to 64 bits of ticks. Outside them it is `E-TYPE` | Decision 0032, which gives the reason: an instant travels as text with a four-digit year. `src/value.ts`; the ends are sent and read back in `test/engine.test.ts` |

Nothing in the spec, the contracts, the laws or the code changes with this record: each already says what is ruled here. What changes is whose the three are.

**What this replaces.** In decision 0032: the word "provisional" on these three points, and the sentences that call them the maintainer's and the owner's to confirm or change. That record is not edited.

**Evidence.** As decision 0032 has it, and nothing new. For the first, experiment E14: a flag under a `not` gives the key nothing on the embedded engine, on `play.clickhouse.com` and on the Cloud service, and the conformance matrix showed the same on the 26.8 baseline. For the other two, the S15 fixtures named above.

**Consequences.**

- Issue #139 closes.
- The first ruling rests on a server behaviour, which issue #136 records. A server that came to read the key through `NOT (1 AND …)` would make the older spelling work again; it would not make this one wrong, and S26 is the same under both.
- The third leaves a `DateTime64` before the year 1 or after the year 9999 with no spelling. A table that holds such instants would reopen it. Issue #140, a timestamp string in the years 1 to 99, is a defect inside the ruled range and is not changed by this.
