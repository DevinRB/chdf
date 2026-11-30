# 0067: A key against the first key's direction is turned over

2026-11-30 · accepted · issue #210 · replaces point 5 of decision 0058

**Context.**

- `first`, `last` and `ewm` compare an order as one tuple, which has one direction (decision 0058). So an order whose keys went both ways refused by name, and the workaround was to reverse every key.
- The orders people write go both ways: the longest run first, and of runs as long, the earliest.
- A tuple of turned keys keeps the one comparison, and with it `argMinOrNull`, `argMaxOrNull` and `arraySort` as they are. The question is only which writing turns a key over exactly, for every value of its type.

**Decision.**

1. The tuple goes in the first key's direction, as before. A key that goes the other way is written so that it sorts the other way:
   - an integer of any width: `bitNot(x)`, which no value overflows and which turns signed and unsigned alike;
   - a float and a decimal: `negate(x)`. NaN stays NaN, and the two zeros still tie;
   - a `Bool`: `not(x)`;
   - a `Date`: `bitNot(toUInt16(x))`; a `Date32`: `bitNot(toInt32(x))`;
   - a `DateTime`: `bitNot(toUInt32(x))`; a `DateTime64`: `bitNot(reinterpretAsInt64(x))`, its ticks, which are negative before 1970;
   - an Enum: `bitNot(toInt16(x))`, its number (S2);
   - an IPv4: `bitNot(toUInt32(x))`, its number (S2).
2. The NULL and NaN flags in front of the key are as they were: they depend on the tuple's direction and the key's `nulls`, which do not turn with the key (S2).
3. A text, a `UUID` and an IPv6 have no such writing. One of them against the first key's direction refuses by name in pass 1, where its type is known: `Compiling first() over an order whose keys go in both directions, with String against the first key's direction`. Giving it the first key's direction, or reversing every key, is the workaround. A text first, with the other keys against it, compiles.

**Evidence.**

- Each writing was run on 26.8 and 26.11 against values near the ends of its type's range: Int128 either side of zero, the smallest Int256, UInt8 at both ends, Date 1970 and 2149, Date32 1900 and 2299, DateTime 1970 and 2106, DateTime64 1900 and 2200, an Enum8 at -128 and 127, IPv4 at both ends, a Decimal128 either side of zero, NaN and both zeros.
- `test/engine.test.ts` pins it on a table of every such type with values at the ends of each range and either side of zero or the epoch, with the first key in each direction, and on the table of decision 0058 with a float key turned over beside NULL and NaN, an Enum, a nullable integer, a time with a NULL and a tie, and an `ewm` in rows and in time: under every setting of `REDUCTION_SETTINGS`, on the embedded engine, on the baseline server under each profile, and on 26.11.
- `test/generate.ts` turns a key after the first, where its type can, from a stream of its own, so that every seed draws what it drew before.

**Consequences.**

- `first`, `last` and `ewm` take any order whose key set is proved unique, except a text, a UUID or an IPv6 against the first key. Those wait for a writing that turns a text over, which the server does not offer for every value; nobody has asked for one.
- `dogfood/queries.ts` asks when each workflow's slowest run started, which needs it.
