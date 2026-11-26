# E2: Codecs

Issue #13, milestone M0. Spec §9.3, §9.4, §9.7; open questions O-2 and O-10. What follows from it is in `decisions/0011-codecs.md`.

## What was asked, and the answers

| Hypothesis (spec §15, §16) | Answer |
| :-- | :-- |
| Arrow decodes at least three times faster than JSON | **It depends on what "decodes" means, and on the runtime.** To open the columns: 200 to 500 times faster. To read every value out as a JS value, strings included: 3.5 to 4.4 times in Node, 1.6 to 2.3 times in Chromium, with Flechette as shipped. With strings decoded per batch instead of per value: 3.7 to 6.5 times in both. With apache-arrow: 1.0 to 1.9 times |
| A `RowBinaryWithNamesAndTypes` decoder fits under 4 kB gzip | **True.** 1.52 kB |
| ...and removes the JSON transport projection (O-2) | **True** for every type in §9.3's table: 41 types checked against the engine with no cast. Opaque types are cast to text under every codec, so the projection stage itself stays |
| The Arrow end-of-stream marker is reliable enough that its absence signals failure (O-10) | **Absence, yes; presence proves nothing.** A stream without the marker is cut, and a walk over the framing finds every cut. Neither Arrow library looks for the marker. And the embedded engine wrote the marker at the end of a query that had failed |

## The machine

A shared cloud container. Other jobs ran on the host during the measurements, and it shows: the same cell varies by about a quarter run to run. Read differences under 1.3× as no difference.

| | |
| :-- | :-- |
| CPU | Intel(R) Xeon(R) Processor @ 2.10GHz, 4 logical cores (`/proc/cpuinfo`) |
| Memory | 15.7 GiB |
| Kernel | Linux 6.18.44, x64 |
| Node | 22.23.5 (V8 12.4) |
| Browser | Chromium 158.0.8127.36, headless, through Playwright 1.63.0 |
| ClickHouse | 26.11.1.1, embedded (`chdb` 3.6.0) |
| Libraries | `@uwdata/flechette` 2.8.1, `apache-arrow` 21.2.0, `esbuild` 0.28.2 |
| Date | 2026-11-26 |

`results/machine.json` has the same, written by the script.

## The dataset

`gen.mjs` builds it in the embedded engine: every column is `cityHash64(row number, seed, column)` shaped into a type, so the data is fixed and nothing is stored in git. Two sizes, 10⁵ and 10⁶ rows, 16 columns:

| Column | Type | Content |
| :-- | :-- | :-- |
| `id` | `UInt64` | the row number |
| `i32`, `u8` | `Int32`, `UInt8` | |
| `i64` | `Int64` | the full 64-bit range: over 99% of values cannot be held in a double |
| `f64` | `Float64` | three in a thousand are NaN, +inf or -inf |
| `f32` | `Float32` | |
| `dec` | `Decimal(18, 4)` | up to 18 digits |
| `s` | `String` | 11 to 22 bytes, a fifth with Greek letters |
| `ns` | `Nullable(String)` | a quarter NULL, else 16 hex digits |
| `ni` | `Nullable(Int32)` | a fifth NULL |
| `lc` | `LowCardinality(String)` | 200 distinct values |
| `ts` | `DateTime64(3, 'UTC')` | |
| `d` | `Date` | |
| `e` | `Enum8` | four names |
| `b` | `Bool` | |
| `arr` | `Array(Int32)` | 0 to 4 elements |

Each is exported five ways:

| Name | Format and settings |
| :-- | :-- |
| `json` | `JSONCompactEachRowWithNamesAndTypes` under the transport projection of §9.3 (`toString` on 64-bit integers and decimals, `toString(toUnixTimestamp64Milli(...))` on `DateTime64`), and `output_format_json_quote_denormals = 1` |
| `json_plain` | the same format, `SELECT *`, engine defaults. Not timed; it shows what the projection is for |
| `rowbinary` | `RowBinaryWithNamesAndTypes`, `SELECT *` |
| `arrow` | `ArrowStream`, the spec's preferred settings: `output_format_arrow_compression_method = 'none'`, `output_format_arrow_low_cardinality_as_dictionary = 1` |
| `arrow_default` | `ArrowStream`, engine defaults, which compress with LZ4 frame. Not timed: neither library decodes it without a codec plug-in (both were tried; both refuse) |

The engine cut the Arrow streams into 13 record batches for 10⁵ rows and 123 for 10⁶ (about 8 000 rows each), plus one dictionary message.

## What "decoded" means

The codecs do not do the same work at the same moment, so there are two stages and the tables give both, cumulatively. `codecs.mjs` is the definition.

**Columns.** The call returns and every column is addressable without reading the payload again.

- Arrow: `tableFromIPC(bytes)`. Views over the payload. Nothing is copied and no value is looked at.
- RowBinary: one pass over every row, because the format is row by row and has no lengths up front. Numbers are copied into one typed array per column; strings stay as `[start, length]` pairs into the payload.
- JSON: `TextDecoder`, then one `JSON.parse` over the payload with newlines turned into commas. Every value is now a JS value, in rows. (One `JSON.parse` per line was tried and is not faster.)

**Values.** The same target for every codec: one contiguous typed array per numeric column, and every string a JS string.

- Arrow: `column.toArray()` on every column. Batches are concatenated; strings are decoded.
- RowBinary: `strings()` on every string column.
- JSON: rows to columns. The exact types arrive as text and are turned into `BigInt64Array` (`BigInt(text)`; a decimal as its scaled integer). "JSON, exact values left as text" skips that conversion, to show its share.

64-bit integers, decimals and `DateTime64` ticks end as `BigInt64Array` or `BigUint64Array` under RowBinary and JSON. The Arrow libraries keep their own forms where they differ: `Decimal(18, 4)` is a 128-bit decimal on the wire, and Flechette's `toArray()` returns an array of `BigInt` for it.

The two "batched strings" rows change one thing: `strings.mjs` decodes a column's strings with one `TextDecoder` call and slices the result, where both Arrow libraries and `rowbinary.mjs` call `TextDecoder` once per string.

**Agreement first.** `verify.mjs` decodes every dataset with every codec, renders each cell as a canonical string, hashes each column, and requires all codecs to agree and the RowBinary values to reproduce sums the engine computed over the same table. It also requires the batched strings to equal the unbatched ones, string by string (3.3 million of them). It exits non-zero otherwise. `results/verify.json` has the hashes. Nothing was timed before this passed.

**Timing.** Each cell runs in a fresh process: a fresh `node`, or a fresh Chromium. The payload is loaded first and is not timed. One cold decode gives the peak memory, then warm-up runs, then timed runs: 5 and 21 for 10⁵ rows, 2 and 9 for 10⁶. A collection is forced between runs, outside the timed region (`--expose-gc` in both runtimes); a collection the decoder itself triggers is inside it. Chromium's clock is coarsened to 0.1 ms, which matters only for the Arrow "columns" cells.

**Memory.** The high-water mark of the process's resident set (`VmHWM` in `/proc`), reset after the payload is loaded, read after the first decode with its result still alive. For Chromium the process is the renderer. This is the peak the decode added, garbage included; it is an upper bound on what the result retains.

## Results

Generated by `report.mjs` into `results/tables.md` from `results/node.json` and `results/chromium.json`.

### Decode time, ms: median (min–max)

| Codec | Rows | Node: columns | Node: values | Chromium: columns | Chromium: values |
| :-- | --: | --: | --: | --: | --: |
| JSON, exact values to `BigInt` | 10^5 | 333 (201–399) | 450 (330–546) | 214 (183–286) | 338 (308–398) |
| JSON, exact values left as text | 10^5 | 339 (193–399) | 425 (284–581) | 218 (191–272) | 305 (248–337) |
| RowBinary | 10^5 | 41.3 (37.3–53.7) | 79.2 (69.6–92.7) | 47.2 (42.1–72.4) | 198 (177–280) |
| RowBinary, batched strings | 10^5 | 44.7 (36.9–68.5) | 78.1 (65.2–117) | 49.9 (41.3–77.6) | 80.9 (67.5–120) |
| Arrow, Flechette | 10^5 | 1.23 (0.68–5.96) | 102 (74.2–205) | 1.10 (0.90–5.30) | 149 (131–194) |
| Arrow, Flechette, batched strings | 10^5 | 1.20 (0.78–6.07) | 83.3 (71.6–124) | 1.20 (0.80–2.80) | 51.8 (41.5–75.5) |
| Arrow, apache-arrow | 10^5 | 2.91 (2.34–7.37) | 240 (194–325) | 4.50 (2.20–8.20) | 284 (221–327) |
| JSON, exact values to `BigInt` | 10^6 | 2294 (1956–3656) | 3681 (3326–5499) | 2125 (2085–2528) | 3343 (3286–3917) |
| JSON, exact values left as text | 10^6 | 3222 (2079–4516) | 4475 (3132–5845) | 2132 (1993–2492) | 2955 (2846–3429) |
| RowBinary | 10^6 | 566 (455–713) | 1498 (1163–2060) | 443 (414–532) | 2398 (2230–2716) |
| RowBinary, batched strings | 10^6 | 454 (387–660) | 1173 (957–1401) | 435 (374–566) | 892 (736–1107) |
| Arrow, Flechette | 10^6 | 11.0 (6.13–14.5) | 1060 (966–1777) | 4.20 (3.10–6.90) | 2151 (2042–2315) |
| Arrow, Flechette, batched strings | 10^6 | 4.44 (3.88–14.6) | 963 (883–1028) | 6.40 (3.60–9.90) | 903 (812–1309) |
| Arrow, apache-arrow | 10^6 | 21.9 (13.7–40.7) | 2939 (2538–3321) | 15.7 (11.0–22.7) | 3481 (2893–4132) |

All 28 cells ran, the 10⁶-row ones in the browser included.

The Node 10⁶ JSON rows show the noise plainly: "left as text" does strictly less work than "to `BigInt`" and came out slower, with a spread from 3.1 to 5.8 seconds. Something else was using the host.

### Ratios to JSON

Medians; above 1 is faster than "JSON, exact values to `BigInt`".

| Codec | Rows | Node: columns | Node: values | Chromium: columns | Chromium: values |
| :-- | --: | --: | --: | --: | --: |
| JSON, exact values left as text | 10^5 | 1.0× | 1.1× | 1.0× | 1.1× |
| RowBinary | 10^5 | 8.1× | 5.7× | 4.5× | 1.7× |
| RowBinary, batched strings | 10^5 | 7.4× | 5.8× | 4.3× | 4.2× |
| Arrow, Flechette | 10^5 | 270× | 4.4× | 195× | 2.3× |
| Arrow, Flechette, batched strings | 10^5 | 277× | 5.4× | 179× | 6.5× |
| Arrow, apache-arrow | 10^5 | 114× | 1.9× | 48× | 1.2× |
| JSON, exact values left as text | 10^6 | 0.7× | 0.8× | 1.0× | 1.1× |
| RowBinary | 10^6 | 4.1× | 2.5× | 4.8× | 1.4× |
| RowBinary, batched strings | 10^6 | 5.1× | 3.1× | 4.9× | 3.7× |
| Arrow, Flechette | 10^6 | 209× | 3.5× | 506× | 1.6× |
| Arrow, Flechette, batched strings | 10^6 | 517× | 3.8× | 332× | 3.7× |
| Arrow, apache-arrow | 10^6 | 105× | 1.3× | 135× | 1.0× |

What the tables say:

- **Opening an Arrow stream is free**, as §9.7 supposed: 1 ms for 10⁵ rows, 4 to 11 ms for 10⁶, on the calling thread.
- **Reading everything out is not, under any codec, and strings are why.** In Chromium, one `TextDecoder.decode` call per string costs about half a microsecond more than a slice; 10⁶ rows here hold 3 million strings. Flechette spends 2.1 s on it. Decoding a batch's strings in one call and slicing takes the whole read to 0.9 s. In Node the per-call cost is small and batching changes little.
- **RowBinary reads values out about as fast as Arrow**: within 1.6× in every cell, ahead in some. What Arrow has that RowBinary cannot is the free open: a caller that wants three columns of sixteen, or the first screen of rows, pays for those only. RowBinary pays 0.4 to 0.6 s per 10⁶ rows before anything is readable.
- **`JSON.parse` is two thirds of JSON's cost.** The `BigInt` conversion of exact values is about a tenth in Chromium; in Node it is lost in the noise.
- **apache-arrow is 1.6 to 2.8 times slower than Flechette to read out, and five times larger.** The spec's choice of Flechette holds.

`breakdown.mjs` times Flechette's `toArray()` per column in Node (10⁵ rows, 66 ms in all): the three string columns take 39%, `Array(Int32)` 25%, `Decimal` 13% (a `BigInt` per value), `DateTime64` 9%, and the six plain numeric columns under 3% together. `results/breakdown.json`.

### Peak memory of the first decode, MiB

Over the process with the payload already loaded.

| Codec | Rows | Payload | Node | Chromium renderer |
| :-- | --: | --: | --: | --: |
| JSON, exact values to `BigInt` | 10^5 | 21 | 156 | 183 |
| JSON, exact values left as text | 10^5 | 21 | 156 | 166 |
| RowBinary | 10^5 | 11 | 37 | 71 |
| RowBinary, batched strings | 10^5 | 11 | 29 | 40 |
| Arrow, Flechette | 10^5 | 12 | 35 | 72 |
| Arrow, Flechette, batched strings | 10^5 | 12 | 45 | 42 |
| Arrow, apache-arrow | 10^5 | 12 | 109 | 123 |
| JSON, exact values to `BigInt` | 10^6 | 212 | 1631 | 1388 |
| JSON, exact values left as text | 10^6 | 212 | 1627 | 1373 |
| RowBinary | 10^6 | 111 | 239 | 506 |
| RowBinary, batched strings | 10^6 | 111 | 356 | 329 |
| Arrow, Flechette | 10^6 | 115 | 308 | 552 |
| Arrow, Flechette, batched strings | 10^6 | 115 | 368 | 307 |
| Arrow, apache-arrow | 10^6 | 115 | 939 | 874 |

JSON needs 1.4 to 1.6 GB to decode a million rows; RowBinary and Flechette a quarter to half a gigabyte; apache-arrow 0.9 GB. A single measurement per cell, so the small differences among the binary codecs are not findings.

### Payload, MB (10⁶ bytes)

gzip at level 6, standing in for HTTP compression.

| Format | 10^5 rows: raw | gzip | 10^6 rows: raw | gzip |
| :-- | --: | --: | --: | --: |
| `JSONCompactEachRowWithNamesAndTypes`, projected | 22.1 | 8.0 | 221.9 | 80.5 |
| the same, unprojected (inexact; for comparison) | 22.5 | 8.2 | 225.9 | 82.0 |
| `RowBinaryWithNamesAndTypes` | 11.6 | 7.2 | 116.5 | 72.3 |
| `ArrowStream`, uncompressed, dictionaries | 12.1 | 6.5 | 120.6 | 64.6 |
| `ArrowStream`, engine defaults (LZ4 frame) | 9.3 | 7.1 | 92.6 | 70.4 |

The columns are hashes, so this data compresses worse than real data would, under every format. The order is the finding, not the ratios: uncompressed Arrow under gzip is the smallest, which is the arrangement §9.3 prefers, and LZ4 inside Arrow is larger than gzip outside it.

### Decoder size

Bundled and minified by esbuild with the options of the repository's `size` gate, then gzip (`sizes.mjs`).

| Decoder | Minified, bytes | gzip, kB |
| :-- | --: | --: |
| `rowbinary.mjs` | 2855 | 1.52 |
| `json.mjs` (parse and build columns) | 2385 | 1.15 |
| `strings.mjs` (batched strings) | 814 | 0.45 |
| `arrow-frame.mjs` (the framing walk of O-10) | 849 | 0.46 |
| Flechette, `tableFromIPC` only | 25723 | 9.45 |
| Flechette, `tableFromIPC` and the framing walk | 26567 | 9.76 |
| Flechette, whole package | 50541 | 17.1 |
| apache-arrow, `tableFromIPC` only | 219425 | 50.7 |
| apache-arrow, whole package | 234732 | 54.7 |

The spec had "Flechette alone is about 14 KB" and a budget of 18. Its read path is 9.45 kB. No LZ4 or ZSTD plug-in was built or measured.

## RowBinary and the projection

`rowbinary.mjs` is 220 lines with no dependencies and no `eval`. It reads the header, builds one reader per column from the type string, and makes one pass. It handles every integer width to 256 bits, floats, `Decimal` at every precision, `String`, `FixedString`, `UUID`, `IPv4`, `IPv6`, `Date`, `Date32`, `DateTime`, `DateTime64`, `Enum8`, `Enum16` (with the names from the header), `Bool`, `Nullable`, `LowCardinality`, `Array`, `Tuple` and `Map`, nested any way. Values wider than 64 bits are delivered as their little-endian bytes; how a `Table` stores them is O-15. `Time` and `Time64` are mapped but were not tested. It does not handle `Variant`, `Dynamic`, `JSON`, `Nothing`, `AggregateFunction` or the geometry types, which §9.3 casts to text.

`types.mjs` checks 41 types, 2 000 rows each, against the engine: one query fetches the columns as RowBinary with no cast, another renders each column as text in SQL, and the decoded values rendered the same way in JS must match. All 41 match (`results/types.json`). It includes the edges: the 64-bit extremes, NaN and both infinities and -0 compared bit for bit, strings with NUL, tab, newline and a four-byte character compared as bytes, an enum whose names contain a quote, a comma and a parenthesis, NULLs inside arrays, and a nanosecond `DateTime64` with a time zone.

That is the sense in which RowBinary removes the projection: the query is the semantic `SELECT`, and the values are exact. Against that, what JSON needs on this engine version, 26.11 (`results/verify.json`, `unprojectedJson`):

| Type | Unprojected JSON, engine defaults | Values not recovered, of 100 000 |
| :-- | :-- | --: |
| `Int64` across its range | a bare number; `JSON.parse` rounds it | 99 433 |
| `Decimal(18, 4)` | a bare number | 79 505 |
| `Float64` with non-finite values | `null` | 268 (all of them) |
| `UInt64` below 2⁵³ | a bare number | 0 |

The three settings that would quote them (`output_format_json_quote_64bit_integers`, `_decimals`, `_denormals`) all default to 0 on this version. The projection covers the first two without a setting. Nothing in §9.3 covers the third: "non-finite values preserved, never turned into null" holds only with `output_format_json_quote_denormals = 1`, which this experiment set.

Two things the JSON decoder needs that the others do not: the semantic types, because the header says `String` for every projected column; and a date parser, because `Date` arrives as `"2023-09-26"`.

One thing learned while writing the projection: `SELECT toString(id) AS id ... ORDER BY id` sorts by the text. The projection must not let its aliases reach `ORDER BY`. Here the columns are qualified, as decision 0006 already requires of the compiler.

## End of stream (O-10)

`eos.mjs`, results in `results/eos.json`. Four questions, each of which could have gone either way.

**1. Does the engine write the marker when a query succeeds?** Yes, in every case tried: no rows (a schema message and the marker, 184 bytes), one row, 500 batches, LZ4, ZSTD, dictionaries, and the four benchmark streams. Every one ends `FF FF FF FF 00 00 00 00` after its last message.

**2. Does a reader notice a cut?** The 12 MB, 10⁵-row stream was cut at 390 offsets and each prefix given to three readers. Each either threw, or returned without an error.

| Where the cut falls | Cuts | Flechette `tableFromIPC` | apache-arrow `tableFromIPC` | apache-arrow async reader | Framing walk |
| :-- | --: | :-- | :-- | :-- | :-- |
| Exactly on a message boundary | 14 | **14 fewer rows, no error** | **14 fewer rows, no error** | **14 fewer rows, no error** | 14 "boundary" |
| After the last batch: only the marker missing | 1 | all rows, no error | all rows, no error | all rows, no error | "boundary" |
| Inside the marker | 1 | all rows, no error | all rows, no error | all rows, no error | "partial" |
| 1 byte before, or 1, 4, 8 bytes after, a boundary | 59 | 44 throw, **14 fewer rows**, 1 all rows | 15 throw, **42 fewer rows**, 2 all rows | 15 throw, **42 fewer rows**, 2 all rows | 59 "partial" |
| Between a message's metadata and its body | 14 | 14 throw | 14 throw | 14 throw | 14 "partial" |
| Inside a message, 300 seeded random offsets | 300 | 300 throw | 300 throw | 300 throw | 300 "partial" |
| Empty | 1 | no rows, no error | no rows, no error | no rows, no error | "boundary" |

So: neither library requires the marker, and a stream cut between two record batches is a shorter table to both. A random cut rarely lands there (14 offsets in 12 million); a server that stops between two blocks always does. The complete stream is "eos" to the walk.

**3. What check is sound?** `arrow-frame.mjs` walks the framing without decoding: continuation word, metadata length, body length from the message's flatbuffer, next message. It ends in "eos" only when the marker follows the last whole message and ends the payload. It classified all 390 cuts as not complete. It is 0.46 kB.

Looking only at the last eight bytes is not sound. `SELECT toInt64(4294967295)` is `FF FF FF FF 00 00 00 00` on the wire, so a cut after any such value ends in the marker's bytes: constructed in `eos.mjs`, the eight-byte check says complete and the walk says "partial". The benchmark stream has 8 such cut points by chance.

**4. Does the marker mean the query succeeded?** No, at least not from this engine. `SELECT number, throwIf(number = 150000) FROM numbers(200000) INTO OUTFILE ... FORMAT ArrowStream` fails with code 395, and leaves a file of 15 batches, 150 000 rows, **ending in the marker**. The walk says "eos"; Flechette reads 150 000 rows with no error. The engine closes the format properly on its way out of a failed query.

This is the embedded engine writing a file. Whether the HTTP interface does the same when a query fails after the first block was sent is **not measured here**: there is no server on this machine. If it does, the marker is present on a failed response and only the exception block (§9.4 steps 2 and 3) tells. If it does not, the stream ends with the exception text, and the walk rejects that: with the text of a real exception block appended at 315 cut points, the walk never said "eos" (300 "partial", 15 "invalid"). That last result does not depend on luck: the marker needs four `0xFF` bytes and UTF-8 text contains none.

**The fallback formats.** Neither has an end marker. The first 50 000 rows, exported alone, are byte for byte a prefix of the 100 000-row export, under both formats; cut there, both decoders return 50 000 rows and no error. Cut at 200 random offsets, RowBinary threw 200 times; JSON threw 199 times and once returned fewer rows, where the cut fell at the end of a line.

## What was not measured

- A real server over HTTP: chunked responses, the exception block, the marker after a mid-stream failure. Everything here is the embedded engine's output read from a buffer.
- Streaming decode. Every codec was given the whole payload. Arrow and RowBinary can both be decoded as they arrive; time to first row was not measured.
- Compressed Arrow, and the LZ4 and ZSTD plug-ins: neither their size nor their speed.
- Firefox, Safari, or any device but this one. In particular no phone.
- A dataset with wide numeric columns and few strings, where Arrow's zero-copy columns would show most, or one of long strings.
- A tuned RowBinary decoder. This one is a first version: its typed arrays grow by doubling, and a profile shows a quarter of its time in the collector.
- Peak memory in Chromium is the renderer's resident set, one sample per cell.

## Files

| | |
| :-- | :-- |
| `gen.mjs` | The dataset and the five exports, into `data/` (not committed, 835 MB) |
| `codecs.mjs` | The codecs behind one interface; the canonical form and the hash |
| `rowbinary.mjs`, `json.mjs`, `strings.mjs`, `arrow-frame.mjs` | The decoders written for this experiment |
| `verify.mjs` | All codecs agree with each other and with the engine |
| `types.mjs` | The RowBinary decoder, type by type, against the engine |
| `sizes.mjs` | Decoder sizes |
| `bench-core.mjs`, `bench-node.mjs`, `bench-browser.mjs`, `browser-entry.mjs`, `proc.mjs` | The timing loop, and its two hosts |
| `breakdown.mjs` | Where Flechette's read-out time goes, per column |
| `eos.mjs` | End of stream |
| `report.mjs` | `results/*.json` to `results/tables.md` |
| `results/` | Everything the scripts wrote; the numbers above are from these files |

## Running it

```
npm ci                      # at the repository root: chdb and esbuild
cd experiments/E2
npm ci                      # apache-arrow and Flechette, here only
npm run all                 # about 25 minutes; or one script at a time
```

`bench-browser.mjs` expects Playwright and its Chromium to be installed on the machine already; it is not a dependency of this directory or of the repository. Memory figures need Linux (`/proc`). Timings will differ on another machine; the checksums in `results/verify.json` will not.
