# 0011: The codecs are measured; O-2 and O-10 are proposed, not decided

2026-11-26 · accepted for the measurements; the answers to O-2 and O-10 are proposals that wait for the owner · issue #13

**Context.** Spec §9.3 and §15 carried three M0 hypotheses about codecs: Arrow decodes at least three times faster than JSON; a `RowBinaryWithNamesAndTypes` decoder fits under 4 kB gzip and removes the JSON transport projection (O-2); the Arrow end-of-stream marker is reliable enough that its absence signals failure (O-10). Experiment E2 measured them. O-2 and O-10 are **[OPEN]**, so a person decides them (§14); this record states what was measured, replaces the **[HYP]** numbers, and proposes.

**Decision.**

What the measurements settle, now written into the spec:

| Where | Was | Is |
| :-- | :-- | :-- |
| §3.2, `chdf/arrow` | "Flechette alone is about 14 KB", 18 KB **[HYP M0]** | Flechette's reader is 9.5 kB gzip; with a framing check, 9.8 kB. The LZ4 and ZSTD plug-ins were not built or counted. The budget is still to be set when M1C builds the entry point (§3.2 says so) |
| §9.3, the RowBinary column | **[HYP M0]** | Confirmed on ClickHouse 26.11: every type in the column arrives exact with no cast. The decoder is 1.5 kB gzip |
| §9.7, "decoding is mostly view creation" | **[HYP M0]** | True of opening the columns: 4 to 11 ms for 10⁶ rows of 16 columns. Not true of reading strings out, which costs about the same under every codec |
| §15, Arrow at least 3× faster than JSON | hypothesis | True to open columns (200 to 500×). To read every value out: true in Node (3.5 to 4.4×), false in Chromium with Flechette as shipped (1.6 to 2.3×), true in both when strings are decoded per batch (3.7 to 6.5×). False for apache-arrow everywhere (1.0 to 1.9×) |
| §15, RowBinary under 4 kB and no projection | hypothesis | True: 1.5 kB, no cast |

Nothing else in the spec changes. `spec/contracts.ts` and `LAWS.md` are untouched.

**Proposed for the owner.**

1. *O-2: make `RowBinaryWithNamesAndTypes` the fallback codec.* It is exact with no projection, where JSON needs a cast for three families of types and a setting for non-finite floats. It decodes 4 to 8 times faster than `JSON.parse` alone, peaks at a sixth to two fifths of JSON's memory, and its decoder is 0.4 kB larger than the JSON column builder it replaces. Two costs: a RowBinary payload is not readable in a network panel, and it has no place to carry totals or an exception, so metadata requests could stay JSON.
2. *The first hypothesis's "if false" does not fire, but its reason has changed.* Arrow's advantage over RowBinary is the lazy open (nothing is read until asked for) and zero-copy numeric columns, not the speed of reading everything out: with every value read out, the two are within 1.6 times of each other, and which one is ahead changes with the runtime and the size. Keep Arrow the default for data; expect `chdf/arrow` to matter for wide numeric results and partial reads, and not for string-heavy ones.
3. *Decode strings per batch, not per value.* Both Arrow libraries call `TextDecoder` once per string. In Chromium that call is most of the "values" time. One call per batch and a slice per value (`experiments/E2/strings.mjs`, 0.45 kB) makes the same read 2.4 to 2.9 times faster in Chromium, with the same strings out. This belongs to `Table`, above either binary codec.
4. *O-10: the marker is necessary and not sufficient.* Absence is a sound signal of a cut stream, if chdf checks it itself by walking the message framing: neither library checks it, and both return fewer rows without an error when a stream is cut on a message boundary. Presence is not proof of success: the embedded engine, writing to a file, closed a failed query's stream with the marker after 150 000 of 200 000 rows. So §9.4's structural step can raise `E-STREAM-TRUNCATED` for Arrow, and must never be the only evidence that a query succeeded. Whether the HTTP interface also writes the marker after a mid-stream failure was not measured here; it needs a server, and belongs to the mid-stream failure hypothesis of §15.
5. *The same structural step is weaker for the fallback formats than §9.4 reads.* Neither `RowBinaryWithNamesAndTypes` nor `JSONCompactEachRowWithNamesAndTypes` has an end marker. A cut on a row boundary yields a valid, shorter result under both. For them, truncation can only be detected outside the format: the HTTP layer, the exception tag, or a row count.

**Evidence.** `experiments/E2/`: the README has the method, the machine and every table; `results/` has the raw numbers; the scripts regenerate all of it. In short, on a 4-core shared cloud container, Node 22.23 and Chromium 158, ClickHouse 26.11 embedded, datasets of 10⁵ and 10⁶ rows by 16 mixed-type columns, each codec's output verified equal by checksum before timing:

| Codec, 10⁶ rows | Node: columns / values, ms | Chromium: columns / values, ms | Peak memory, MiB (Node / Chromium) | Payload raw / gzip, MB | Decoder, kB gzip |
| :-- | --: | --: | --: | --: | --: |
| JSON, projected | 2294 / 3681 | 2125 / 3343 | 1631 / 1388 | 221.9 / 80.5 | 1.15 |
| RowBinary | 566 / 1498 | 443 / 2398 | 239 / 506 | 116.5 / 72.3 | 1.52 |
| RowBinary, strings per column | 454 / 1173 | 435 / 892 | 356 / 329 | 116.5 / 72.3 | 1.52 + 0.45 |
| Arrow, Flechette | 11.0 / 1060 | 4.2 / 2151 | 308 / 552 | 120.6 / 64.6 | 9.45 |
| Arrow, Flechette, strings per batch | 4.4 / 963 | 6.4 / 903 | 368 / 307 | 120.6 / 64.6 | 9.45 + 0.45 |
| Arrow, apache-arrow | 21.9 / 2939 | 15.7 / 3481 | 939 / 874 | 120.6 / 64.6 | 50.7 |

"Columns" is the time until every column is addressable; "values" adds reading every value out, strings as JS strings. Medians; the spread run to run is about a quarter, so differences under 1.3× mean nothing.

On the marker: of 390 cuts of a complete 12 MB stream, a framing walk classified all 390 as not complete and the complete stream as complete; Flechette returned fewer rows with no error for 29 of them and apache-arrow for 57, and both returned every row with no error when only the marker was missing; a check of the last eight bytes alone is fooled by a cut inside a 64-bit column holding 4294967295.

**Consequences.**

- W2 (results and the fallback codec) can start from a decoder that exists and is measured, whichever way O-2 goes. If O-2 goes to RowBinary, the JSON column of §9.3's table and the JSON half of the transport projection can be retired by a later decision; the projection stage itself stays, because opaque types are cast to text under every codec.
- Findings the spec does not yet reflect, each small, left for the decisions that own them:
  - Under JSON, "non-finite values preserved" needs `output_format_json_quote_denormals = 1`; the default prints `null`. Where that setting is not changeable the projection would have to cast floats too. On 26.11 the defaults also print 64-bit integers and decimals as bare numbers, so the projection is what keeps them exact, not a setting.
  - Under Arrow, ClickHouse sends an `Enum` as its integer code with no names, `Decimal(18, 4)` as a 128-bit decimal, and `Date` as a 32-bit day count. "Native" in the Arrow column means these.
  - With the server's default Arrow compression (LZ4 frame) neither library decodes anything without a codec plug-in, so the plug-in is on the path of every server where the setting is not changeable.
  - Uncompressed Arrow is about half the size of JSON before HTTP compression and four fifths of it after, on this dataset, which is mostly hashes and compresses badly. Real data will differ.
- These are measurements of one engine version, one machine and one dataset. What would reopen them: a ClickHouse version that changes a format, a Flechette release that decodes strings in bulk, or a device class (a phone) where the ratios differ. B3's matrix should re-run `experiments/E2/types.mjs` and `eos.mjs` on a real server.
- The RowBinary decoder is experiment code. It is not in `src/`, is not covered by the gates, and has not been tuned.
