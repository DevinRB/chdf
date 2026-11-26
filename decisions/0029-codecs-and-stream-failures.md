# 0029: RowBinary is the fallback codec, and §9.4 detects what it was missing, by ten rulings

2026-11-26 · accepted · issues #92 and #112 · the owner's decision

**Context.** Two experiments ended in proposals that waited for a person. E2 (decision 0011, issue #92) measured the codecs and proposed answers to O-2 and O-10. E3 (decision 0015, issue #112) applied §9.4 as it was written to 4 438 injected failures: 2 845 were caught by a step, 594 only because `fetch` rejected the read, 232 damaged nothing, 270 stalled without end, 6 ended the Node process inside `fetch`, and 491 were accepted as complete results. The owner ruled on both issues: the four items of #92 "as recommended", and the six of #112 "as recommended". This record writes the ten rulings into the spec. Nothing is built by it: the transport, the codecs and the result are M1C (W1 to W4), and there is no code of theirs in `src/` to change.

**Decision.**

| | Ruling | Rests on | What changed |
| :-- | :-- | :-- | :-- |
| 7a | The fallback codec is `RowBinaryWithNamesAndTypes`. JSON is not a result codec of chdf. Answers O-2 | E2: reading every value of 10⁶ mixed-type rows takes 1 498 ms against 3 681 ms for JSON in Node, peak memory 239 MiB against 1 631 MiB, payload 117 MB against 222 MB; the decoder is 1.52 kB gzip against a hypothesis of 4 kB; 41 types of 2 000 rows each read exactly with no cast, where JSON needs a projection to keep 64-bit integers and decimals exact and loses them by default on 26.11. E3: under JSON with `http_write_exception_in_output_format = 1` a failure is a row that reads as data | Spec §9.3 (the fallback paragraph, the projection paragraph, the type table, the closing paragraph), §9.7, §15, §16. Contracts: the doc comments of `Codec` and of `ResultColumn.transport` |
| 7b | The Arrow end-of-stream marker is necessary and not sufficient. chdf checks the framing itself. Answers O-10 | E2: a walk of 0.46 kB over the IPC messages classified all 390 cuts of a 12 MB stream; neither Arrow library checks the marker; Flechette returned fewer rows with no error for 29 cuts and apache-arrow for 57; a failed query written to a file by the embedded engine ended with the marker. E3: over HTTP a failed query left no marker in 86 of 86 responses on 26.8 and 26.11; on 26.8 a result cut by `max_execution_time` in overflow mode `break` has no marker although the server reports success (9 of 9), and 26.11 writes it | Spec §9.4: rule 6 and the paragraph on the marker; §16 |
| 7c | The Arrow library is Flechette | E2: its reader is 9.45 kB gzip against 50.7 kB for apache-arrow, and it reads values out 2 to 3 times faster | Spec §9.3, §3.2. The spec already named Flechette; this confirms it |
| 7d | `chdf/arrow` decodes strings per batch, not by one `TextDecoder.decode` per string | E2: in Chromium that makes reading every value 2.4 to 2.9 times faster, for 0.45 kB | Spec §9.3, §3.2 |
| 18a | A rejected read is a truncated stream. It is the first rule | E3: in 594 cells the rejection was the only signal; a clean close and a reset were always caught this way, 1 872 of 1 872 | Spec §9.4 rule 1 |
| 18b | An idle timeout: no byte for 30 seconds fails the read. The default is 30 seconds, configurable per connection | E3: 270 cells stalled without end, and §9.4 had no clock | Spec §9.4 rule 2. Contracts: `ConnectOptions.idleTimeout` |
| 18c | The status step also reads the exception-code header on an HTTP 200, and does not assume an error body begins with the exception text | E3: under buffering with progress headers a slow failure is HTTP 200 with the code header set (36 cells, which the old steps reported as a truncated stream); under compression an HTTP 500 body is compressed rows followed by the bare exception text | Spec §9.4 rule 3 |
| 18d | On the framed tier the stream must end with its final `progress` packet, and its row count is compared with the rows received. An `exception` packet is a failure | E3: 92 framed cells were accepted that this closes: a cut on a packet boundary ended correctly, a packet missing or repeated, the exception packet swallowed | Spec §9.4 rule 4 |
| 18e | RowBinary is sent buffered, and its row count is checked. Arrow keeps streaming, checked by 7b | E3: RowBinary has no end marker, and 44 of 252 responses that an intermediary truncated and ended correctly were accepted. `wait_end_of_query=1` is a URL parameter accepted under `readonly = 1`; with it a failed query is a real HTTP error with the code header, and `result_rows` in the summary header is right (it is 0 without it). About 0.2 s to the response headers on a 73 MB result | Spec §9.4 rule 7 and "What streams"; §9.1, one probe row; §9.3; §15; §17 |
| 18f | Integrity in transit is the job of the transport security, not of §9.4 | E3: a flipped bit that keeps the framing and the row count was accepted in 29 to 50 cells per codec over plain HTTP. TLS was not measured | Spec §9.4, "Not detected"; §17 |

**§9.4 as it now reads** is seven rules, in order: a rejected read; the idle timeout; the status and the exception-code header; the framed tier; tag mode; structure; buffering and the row count of the fallback codec. The old steps 1 to 5 are rules 3 to 7, and the two that are new come first.

**Which error code.** No code was added. A rejected read (18a) and an idle timeout (18b) are both `E-STREAM-TRUNCATED`, which §13 defines as "Transport truncation" with the fix "Run the query again: the response ended early, and a partial result is never returned as a whole one." That fix is the right one for a stream that stopped arriving. §13, `errors.json` and `fixes.json` are unchanged.

**What the rulings did not say and the text had to.** Each is a reading by the writer of this record, and each can be overruled without touching the others.

- *Rule 1 and the server's own failure.* The ruling says a rejected read is `E-STREAM-TRUNCATED`. The server's own mid-stream failure also rejects the read (74 of 74), and its exception block is sometimes delivered before the rejection. Decision 0015's proposal 1, which the ruling approved, ends "unless a later step can name the server's error from them". So rule 1 says: the response has failed whatever arrived; it is `E-SERVER` when the bytes that arrived carry the server's exception, and `E-STREAM-TRUNCATED` otherwise.
- *When the idle clock runs.* A buffered response sends nothing until the query has ended, so a clock that started with the request would fail every buffered query of more than 30 seconds, and 18e buffers the whole fallback tier. Rule 2 therefore times the body: the clock starts when the response's headers have arrived and starts again at every chunk. The time before the headers is the query's running time, bounded by the budget and the caller's signal. E3's stalls were all of this kind: headers sent, then silence.
- *Where the option lives.* `ConnectOptions.idleTimeout?: FixedDurationInput`, default `"30s"`. The ruling says per connection, so it is not in `QueryBudget`, which is also per query. `FixedDurationInput` is how the contracts spell a fixed length a user writes (`cached`, `last`, `tolerance`).
- *Metadata requests.* The sentence this replaces had JSON serve "metadata requests and data when `chdf/arrow` is not loaded" unless O-2 went to RowBinary. It now has RowBinary serve both. Decision 0011 had noted that metadata requests "could stay JSON"; the ruling says JSON is not a result codec, and the core then carries one decoder.
- *The summary header unreadable.* 18e compares the rows received with the summary header. Where that header cannot be read from the page's origin the count cannot be compared, and the spec says so (§9.4 rule 7, and a row of §9.1's table so that `doctor()` reports it). Whether the header is readable cross-origin was not measured: E3 measured the tag header (210 of 210). What chdf should do there beyond saying so is not decided.
- *A streamed Arrow result has no row count.* The framing walk catches every cut. It does not catch a whole message removed or repeated in transit, which keeps the framing. E3 counted those among the misses, and they fall under 18f; "Not detected" names them.

**JSON's traces.**

- *The type table of §9.3* loses its JSON column. The claim in it that JSON preserves non-finite values goes with the column (E2 had found it true only under a setting).
- *The projection stage stays*, for opaque types only: they are cast to a documented text form under every codec, as E2 said. The casts that kept 64-bit integers, decimals and `DateTime64` exact under JSON are gone. Under RowBinary, for a plan with no opaque column, `wireSql` is `sql`.
- *`json_compact` is still a member of `Codec`.* Nothing else in the contracts needs it. But `src/sql.ts` reports it as the codec of every compiled query (`codec: "json_compact"`, in the type and in the value), the public types are the contracts, and this change is to the specification only. Removing the member is therefore a change to the compiler and its pinned outputs, and is left for the change that makes the compiler report `row_binary`. Until then the member's doc comment says that it is not a result codec, that no transport asks for it and that L4 does not cover it.
- *`ResultColumn.transport`* keeps its one value, `"json-text"`. Its doc comment now says what it marks: an opaque type sent as text, under every codec. Renaming the value is not required by a ruling and was not done.
- *`row_binary` is inside L4's matrix.* L4 quantifies over codecs and names none, so `LAWS.md` is untouched.

**The probe table of §9.1.** Decision 0015 noted that it lacks two server settings whose values change what a failure looks like. Neither gets a row, and the spec says why in a paragraph under the table. `http_write_exception_in_output_format` changes JSON output only (E3: no change under Arrow or RowBinary), and no result travels as JSON. `send_progress_in_http_headers` makes a buffered failure an HTTP 200 with the exception-code header, and rule 3 reads that header on every status, so the procedure is the same whatever the value; where headers cannot be read, E3 saw those 36 cells caught by structure as a truncated stream, which is the degraded failure detail §17 already lists. One row is added, for 18e: the row count of a buffered result needs the summary header present and readable.

**Not decided.**

- The budget of `chdf/arrow`. Its measured parts are in §3.2: the reader 9.45 kB, the framing check 0.46 kB, strings per batch 0.45 kB, measured apart, with the LZ4 and ZSTD plug-ins not built or counted. The number is set when M1C builds the entry point, as decision 0011 said.
- ClickHouse Cloud endpoints, a cluster, and a replica dying mid-stream.
- TLS, HTTP/2 and HTTP/3, and a real intermediary: all unmeasured. E3 is plain HTTP/1.1 on loopback through a proxy that misbehaves on purpose.
- Tag mode's fallback to the block's structure when headers are unreadable (decision 0015, proposal 4): the rule's text is as it was.
- Whether a large RowBinary result is decoded in a worker (§9.7).
- What follows when the summary header cannot be read.

**This record closes O-2 and O-10**, which move to the decided list of §16, and **supersedes the proposals** of decisions 0011 and 0015. Those records stand as the account of what was measured.

**Evidence.** `experiments/E2/` and `experiments/E3/`: each README has the method, the machine and every table, and `results/` the raw numbers. The servers were 26.8.47.5 (the baseline) and 26.11.2.4 for E3, and 26.11 embedded for E2. No new measurement was made for this record. `npm run gates` passes with the change.

**Consequences.**

- W1 to W4 can be built from §9.3 and §9.4 as they stand. The wire suite of §14 can now be written to pass: E3's `proxy.mjs` injects every fault of the matrix, and the faults under "Not detected" are in it as accepted, not as detected.
- The fallback tier does not stream. A page without `chdf/arrow` waits for the query to end before its first row, and the server holds the result meanwhile. A page that needs streaming loads `chdf/arrow`.
- A slow stream that is healthy fails at 30 seconds of silence between chunks unless the connection raises `idleTimeout`.
- On 26.8, a result cut by the execution-time limit in `break` mode is raised as `E-STREAM-TRUNCATED` under Arrow, where the server reports success. That is a silent truncation reported loudly; L6's check at M1C should pin it.
- The compiler still reports `json_compact`. The change that builds the fallback codec makes it report `row_binary` and removes the member.
- What would reopen this: a ClickHouse that sends a trailer or a checksum with a result; a measurement over TLS or through a real intermediary that contradicts 18f; a `fetch` that verifies compression checksums everywhere; a baseline that moves.
