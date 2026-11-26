# 0023: A float parameter travels as text again, in a slot of its own type

2026-11-26 · accepted · the owner's decision · supersedes decision 0014

**Context.** Decision 0014 made every float parameter travel as the hex of its bytes, `reinterpret(unhex({p:String}), 'Float64')`, because the baseline of the day, ClickHouse 26.3, did not read float text exactly: 29 % of evenly drawn `Float64` values arrived one unit in the last place off, and `5e-324` arrived as `0`. Decision 0020 then moved the baseline to 26.8, and recorded that 26.8.47.5 and 26.11.2.4 read float text exactly: about 50 000 `Float64` and 37 000 `Float32` bit patterns, in four text spellings, and not one wrong. The reason for 0014 was gone, and what it cost was still there: a slot whose SQL type is `String` where the parameter's reported type is `Float64`, and SQL that is harder to read. Decision 0020 left the choice to the owner. The owner chose: go back to the text slot.

**Decision.**

1. **The slot.** A float is bound as `{p:Float64}`, `{p:Float32}`, `{p:Array(Float64)}` or `{p:Array(Float32)}`: the type in the slot is the type the parameter reports. This is every place a float is bound: a literal, a user parameter, a list beside `IN`, the exponent of `pow`, and the level of a quantile.
2. **The wire.** `wireParams` sends the canonical text of the value (§3.1): the shortest decimal that reads back as the same float, `NaN`, `Infinity`, `-Infinity`, and `-0` for negative zero. A list is one text, `[1,2,0.1]`, like every other list of numbers, and an empty list is `[]`.
3. **`params`, the plan and the plan hash do not change**, as they did not under 0014: only `sql` and what `wireParams` returns moved. The two golden questions that bind a quantile level changed in their SQL line and nowhere else.
4. **Decision 0014 is superseded.** Its measurements stand as measurements of the servers they name; its lowering is no longer what chdf emits. Nothing else of the pull request that carried it is undone: a pinned setting still applies where the server has it, and the type table still runs in the matrix.
5. **NULL in a list of floats is still refused by the wire**, by name. The compiler has already refused one (`E-TYPE`), so no frame reaches this; it stays because the server does not refuse it: `[1,NULL]` in a `{p:Array(Float64)}` slot is read as `[1,0]` on 26.8 and 26.11.

**Evidence.**

- The measurement that the text form is exact on the baseline and the newest release is in decision 0020 and beside decision 0014 (`experiments/float-parameters/`).
- The special values, asked of the server for the bits it received, in a `{p:Float64}` slot, a `{p:Float32}` slot and inside a `{p:Array(Float64)}` slot, on 26.8.47.5 and 26.11.2.4: `NaN` is `0x7ff8000000000000`, `Infinity` and `-Infinity` are `0x7ff0…` and `0xfff0…`, `-0` is `0x8000000000000000`, and `5e-324` is `1` (in the `Float32` slot, the same values at its width: `0x7fc00000`, `0x7f800000`, `0xff800000`, `0x80000000`). Each is the value that was sent. The server also accepts `nan`, `inf` and `-inf`; chdf sends the canonical spelling, which needs no translation.
- `test/engine.test.ts`, "L8 [fixture]: every float arrives as itself, bit for bit, alone and in a list": 2 000 `Float64` and 2 000 `Float32` values from a fixed generator (the edges of the denormals, of the normals and of the range, the values 26.3 misread, short decimals with exponents, and evenly drawn bit patterns), with NaN, both infinities and both zeros, each sent as a literal and compared by the bits the server says it received; then all of them as a list that must find every row of a table holding them by their bits, and their neighbours one unit away as a list that must find none. It was written for the byte form and is unchanged in what it checks. It now pins the text form.
- That test ran on the day of this record on the embedded engine (26.11.1.1), 26.8.47.5 under five settings profiles and 26.11.2.4 under seven, inside the whole conformance matrix: 57 of 57 in every cell that exists. On a 26.3.71.3 server it fails, at `5e-324`, as it should: it is the test that would notice a server that misreads float text.
- `test/sql.test.ts`, "L8 [fixture]: a float is bound in a slot of its own type and travels as its canonical text", pins the SQL and the wire form with no server.

**Consequences.**

- **Below the baseline, floats can arrive wrong, and chdf does not guard against it.** On a server older than 26.8 (26.3 was measured), a float parameter whose text has an exponent, which is any `|x| < 1e-6` or `|x| ≥ 1e21`, can arrive one unit in the last place off, a few denormals further, and `5e-324` as `0`. Nothing is refused and nothing is probed: decision 0020 says chdf is developed for 26.8 and newer and nothing is worked around for an older server. Values JavaScript writes without an exponent were exact on 26.3 as well.
- What pins exactness on the servers chdf supports is the engine test above: on every commit on the embedded engine, and each night on the baseline and the newest release under every profile.
- The SQL is readable again, and a slot's SQL type is the parameter's type: what `params` reports of a parameter is what a reader sees in the statement.
- The core entry point is 195 bytes smaller gzipped (25 190 to 24 995), inside the pin of `BUDGETS.md`, which was not moved.
- What would reopen this: the engine test failing on a supported server, or the baseline moving below 26.8. The byte form of decision 0014 is exact on every server and is the known way back.
