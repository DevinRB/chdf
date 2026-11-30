# 0063: A FixedString compares with text padded

2026-11-29 · accepted · ruled by the owner · issue #221 · found in A11b (#196)

**Context.**

- `eq` of a `String` and a `FixedString` meant one thing on the server and another in the reference interpreter, and the spec did not say which was right.
  - The server pads the shorter with zero bytes, so `'a'` equals `'a\0\0'`.
  - The reference compared byte for byte, padding included.
- A literal beside a `FixedString` already took its type and was padded (S25), so `f.eq("a")` met `'a\0\0'` everywhere.
- As join keys, 26.8 and 26.11 disagreed with each other, because the server drops a `FixedString`'s trailing zero bytes when it brings it to `String`.

**Decision.** The owner chose option 1, the server's meaning ("Padded, as recommended").

1. A `String` beside a `FixedString`, and two `FixedString`s of other widths, compare as the server compares them: the shorter padded with zero bytes. That holds for `eq`, `isIn` and order alike (S27).
2. Zero is the smallest byte, so that is the same as comparing the two with their trailing zero bytes left off. The reference interpreter compares them so.
3. `eq` keeps the plain comparison the printer writes, which already means this on both servers. It is pinned in `test/engine.test.ts`: 'a' beside 'a\0\0', 'ab\0' and 'ab\0\0' beside 'ab\0', 'a\0b' beside 'a\0\0', and order across two widths.
4. A text function still reads a `FixedString` as its text, padding and all (decision 0054). A comparison is not a text function: padding the shorter is what makes a String column mean, beside a `FixedString`, what a String literal already meant.

**Consequences.**

- The reference and the server now agree on these comparisons, which the generator draws whenever a table has both types.
- A join on such keys is A11c's (#223). It must write a key both sides share that compares this way: `toString(f)`, which drops the trailing zero bytes on both servers, beside the String with its own trailing zero bytes left off.
