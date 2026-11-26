# 0014: A float parameter travels as the hex of its bytes

2026-11-26 · accepted · issue #89

**Context.** A bound value reaches the server as text in a typed slot (L8), and decision 0006 lists the lowerings that were established on ClickHouse 26.11. The first nightly matrix ran the same tests on the baseline, 26.3.71.3, and a `Float64` parameter of `5e-324` arrived as `0`. Mapping it (`experiments/float-parameters/`) showed that the one failing case was the visible end of something larger: the baseline does not read float text exactly, in a parameter, in a list parameter or in `toFloat64(String)`.

| What was sent as `{p:Float64}`, shortest round-trip text | 26.3.71.3 | 26.11.2.4 |
| :-- | --: | --: |
| 60 000 random bit patterns, so every exponent equally | 29% wrong | 0 |
| The same, `Float32` (40 000) | 21% wrong | 0 |
| Denormals | wrong by up to 4 units in the last place; `5e-324` is `0` | 0 |
| The top binade, up to `1.797…e308` | 30% wrong | 0 |
| Short decimals with an exponent (`9.283e-67`, `1e126`) | 37% wrong | 0 |
| Values JavaScript writes without an exponent, `1e-6 ≤ \|x\| < 1e21` (100 000: uniform in [0, 1), in [0, 1e6), integers to 2^63, sums of prices, quantile levels) | 0 | 0 |

Wrong means one unit in the last place in nearly every case, two to four in a few: a value that is silently another value. It is the text with an exponent that the baseline misreads. No spelling of the same value is read exactly: seventeen significant digits (28% wrong), no exponent (4%, with the denormals far off and errors between `1e-16` and `1e-12`), the exact decimal expansion (5%), and a hex float is refused. `precise_float_parsing = 1`, which is the default from 26.11, changes nothing in a parameter on 26.3. `Decimal` at every precision and the fraction of a `DateTime64` are read exactly on both (40 000 and 80 000 values).

So there is no wire-only fix: the SQL has to stop asking the server to read a float.

**Decision.**

1. **The slot.** Where the compiler would write `{p:Float64}`, `{p:Float32}`, `{p:Array(Float64)}` or `{p:Array(Float32)}`, it writes `reinterpret(unhex({p:String}), 'Float64')`, with the same type text in the quotes. This is every place a float is bound: a literal, a user parameter, a list beside `IN`, the exponent of `pow`, and the level of a quantile.
2. **The wire.** `wireParams` sends the bytes of the value as the server holds it, least significant first, as lower-case hex: sixteen digits for a `Float64`, eight for a `Float32`. A list is its items end to end, and an empty list is the empty string.
3. **`params` do not change.** A compiled query still says `{ name, type: "Float64", value: "5e-324" }`: the type the value has and its canonical text (§3.1). The plan, the plan hash, the cache key and what `unbound` reports are as they were. Only `sql` moved.
4. **Every other number still travels as text.** Integers and decimals are read digit by digit and were exact wherever measured.

**Evidence.** `experiments/float-parameters/` has the scripts and what each printed. On 26.3.71.3 and 26.11.2.4 in containers, and on the embedded 26.11.1.1, with the analyzer and without it:

- The expression is `Float64` (or `Float32`, or the array) and a constant: `isConstant` is 1, it is accepted as the parameter of an aggregate function, and a primary key is still used for `k > …`, `k IN (…, …)` and `k IN <list>` (same granules as the text slot).
- NaN, both infinities and `-0` arrive as themselves.
- `x IN <list>` gives the same answers as the text list for a `Nullable` column under both values of `transform_null_in`.
- Three other lowerings were tried and dropped. `reinterpretAsFloat64({p:UInt64})` works for one value, but a list of them needs `arrayMap`, which the old analyzer on 26.3 refuses beside `IN` ("not a constant expression") and which the newer server does not use an index for. `reinterpret({p:Array(UInt64)}, 'Array(Float64)')` is refused: only a string reinterprets as an array. `x IN (SELECT reinterpretAsFloat64(arrayJoin({p:Array(UInt64)})))` works and is a second `SELECT`.
- `test/engine.test.ts` pins it on whichever engine runs: 2 005 `Float64` and 2 000 `Float32` values from a fixed generator arrive bit for bit as literals, and as lists find exactly their own rows and none for their neighbours one unit away. On 26.3 that test fails with the text slot and passes with this one. `test/sql.test.ts` pins the SQL and the wire form offline.
- `dogfood/golden/ci.sql` and `review.sql` moved in their SQL line only (the quantile level). No answer moved.

**Consequences.**

- A client that runs `sql` without `wireParams` must send a float the same way: the slot in the SQL says `String`, and beside it is the type the bytes are read as. `"3ff8…"` written most significant first is another number, and a value with fewer bytes than the type is padded, not refused. `wireParams` is the one place that writes them.
- The bytes are little-endian because `reinterpret` reads the server's memory. Every platform ClickHouse is released for is little-endian; a big-endian build would need this revisited.
- A float in the query log is hex. The canonical text is still in `params` and in the golden files.
- The core grew by about 0.2 kB gzip.
- Issue #75 has the same shape: the server reads `-0.500` as a `DateTime64` half a second after the epoch, and `wireParams` refuses that second. Sending the tick count as an integer and building the instant in SQL (`fromUnixTimestamp64Milli({p:Int64}, 'UTC')` and its siblings) would remove the refusal the way this removes the float parser. It is not done here.
- What would reopen this: a baseline whose float parser is exact (26.11's is, on everything measured) makes the text slot correct again, and it is easier to read. The engine test above is the check either way.
