# 0015: Mid-stream failures are measured; §9.4 as written does not catch them all

2026-11-26 · accepted for the measurements; what §9.4 should say, and O-10, are proposals that wait for the owner · issue #14

**Context.** Spec §15 carried an M0 hypothesis: every injected mid-stream failure is detected on every tier. §9.4 lists the detection steps and says the suite will inject failures on every tier and require each to be detected. E2 (decision 0011) had measured the codecs without a server and left two things to this experiment: whether the HTTP interface writes the Arrow end-of-stream marker after a failure (O-10), and what the HTTP layer itself signals. Experiment E3 put real servers (26.8.47.5, the baseline, and 26.11.2.4; 26.3.71.3 for comparison), a fault-injecting proxy and `fetch` in Node and in Chromium behind §9.4's steps, implemented as written, and counted.

**Decision.**

The hypothesis is false as §9.4 is written, and the spec now says so in two places. Nothing else in the spec changes; `spec/contracts.ts` and `LAWS.md` are untouched.

| Where | Was | Is |
| :-- | :-- | :-- |
| §15, the hypothesis row | "Every injected mid-stream failure is detected on every tier" | Measured, and false as §9.4 is written: of 4 438 injected cells, 2 845 caught by a step, 594 only by `fetch` rejecting, 232 harmless, 270 stalled, 6 ended the Node process, 491 accepted as complete. With what is and is not at fault |
| §9.4, after the steps | — | A paragraph of what was measured: how the server ends a failed response in each tier, that `fetch` rejects it, and that the steps do not yet cover a rejected read, a stall, or a row format with no end |

`spec/xref-allow.txt` gains `http_write_exception_in_output_format`: the new text names that server setting, and the list is where the server's names go.

The "if false" of the hypothesis is "buffer small results; restrict streaming". Small results are already buffered (§9.4 step 5), and that tier held: 90 of 90 server failures arrived as real HTTP errors. Whether and how to restrict streaming is the owner's, and is proposal 5 below.

**What the server does** (verified, 924 requests, the same on 26.8 and 26.11 unless said):

- A failure after the first row, streaming: HTTP 200; no `X-ClickHouse-Exception-Code`; the rows of the complete blocks; then `\r\n__exception__\r\n<tag>\r\n<message>\n<length> <tag>\r\n__exception__\r\n`; then the connection closes **without the zero chunk**. The length is the message's bytes with its newline. 240 blocks seen, 240 well formed. `X-ClickHouse-Exception-Tag` is on every response, failed or not. No trailers, ever. `X-ClickHouse-Summary` is written before the first row and its `result_rows` is 0.
- `ArrowStream` after such a failure has no end-of-stream marker: 86 of 86.
- `wait_end_of_query=1`, or a `buffer_size` the result fits in: a real HTTP error with the code header. Both are URL parameters and a `readonly = 1` identity may send them; the settings of the same meaning are refused.
- `framing_output_format` (exists on 26.8 and 26.11, not on 26.3; refused under `readonly = 1`): the last packet is `exception` and the chunked body **is** terminated. A success ends in a `progress` packet with the right `result_rows`.
- HTTP compression, which both runtimes ask for unprompted and `enable_http_compression = 1` grants by default: if nothing had been flushed, a real HTTP error whose body is compressed rows followed by the bare exception text; otherwise HTTP 200 with the block inside a properly finished compressed stream, the chunked body not terminated.
- `http_write_exception_in_output_format = 1` (default 0): no effect on Arrow or RowBinary. Under JSON the exception is a one-cell row of the format and the response ends correctly.
- `send_progress_in_http_headers = 1` with buffering, when a progress header has gone out: **HTTP 200 with `X-ClickHouse-Exception-Code` set** and the exception text as the body.

**Proposed for the owner.**

1. *A rejected read is a failure, and §9.4 should say so first.* The server's own mid-stream failure, a clean close and a reset all leave the chunked body without its terminator, and `fetch` rejected every one: 1 026 of 1 026 clean closes, 846 of 846 resets, 74 of 74 server failures, in Node (`TypeError: terminated`) and Chromium (`TypeError: network error`). In 594 cells that rejection was the only signal. Proposed step 0: if reading the body rejects, the result is `E-STREAM-TRUNCATED` whatever bytes arrived, unless a later step can name the server's error from them.
2. *Step 1 should read the exception-code header, not only the status.* HTTP 200 with `X-ClickHouse-Exception-Code` occurs (36 cells). As written those fall through to step 4 and would be reported as a truncated stream. And "parse the exception body" must not assume the body starts with the exception: under compression it starts with rows.
3. *Step 2 should require the terminal packet.* As written, a framed stream that an intermediary cut on a packet boundary and ended correctly passes, and so does one with a data packet missing or repeated: 92 misses. Requiring the last packet to be `progress` and its `result_rows` to equal the rows received closes all 92. The server documents that packet as the end of a successful stream.
4. *Step 3 names a failure; it does not detect one.* The block is the tail of a body the runtime treats as an error, and the tail is often withheld: Node under gzip delivered it in 1 of 38 direct cells, Chromium in 31 of 38. Where it is not delivered the client knows the stream failed and not why. Keep the step for the message and the code. Its "match the block's structure" fallback raised a false alarm on a RowBinary result whose last value was shaped like a block (4 of 4), and the header it falls back from was readable cross-origin in 210 of 210 Chromium responses, so the fallback could be limited to naming a failure that step 0 already found.
5. *Row formats have no end, so say what stands in for one.* RowBinary and JSON cut on a row boundary and ended correctly by an intermediary are accepted as complete (88 cells); Arrow never is (0 of 264), because of its marker. The same intermediary, swallowing the server's exception block, turns the server's failure into a short result (8 cells). What closes it is a row count: free under framing (the terminal packet) and under buffering (`X-ClickHouse-Summary`, right only there), and absent in plain streaming, where a `count() OVER ()` column supplies it at the price of the server holding the whole result (134 to 147 MB against 6 to 24 MB for a 75 MB result). The choices, for the owner: (a) accept the residue for streamed row formats and state it, since it needs an intermediary that turns an upstream abort into a clean end; (b) stream only Arrow, and send row formats buffered or framed; (c) add the count column to streamed row-format queries above a size. This is the "restrict streaming" of §15.
6. *§9.4 needs a clock.* A stalled stream is neither detected nor wrong: it never ends. 270 cells. The remedy is an idle limit, which is a number for `budget` and someone has to choose it.
7. *JSON and `http_write_exception_in_output_format`.* Probe it. Set it to 0 where changeable. Where it is 1 and fixed, a check that every row is as wide as the names line catches the exception row, except for a result of one String column, where nothing can: there JSON should be sent buffered (`wait_end_of_query=1` is allowed under `readonly = 1`), which turns the failure into a real HTTP error. This is one more reason for O-2 to go to RowBinary, which the setting does not touch.
8. *O-10, the HTTP evidence, added to E2's proposal on issue #92.* Over HTTP the marker was absent after every failure that followed the first row (86 of 86 on 26.8 and 26.11; 33 of 33 on 26.3) and present on every success (26 of 26). So absence is a sound signal there, and the framing walk is what reads it. Two cautions. Presence is still not proof of a whole result: a result cut by `max_result_rows` in `break` mode has the marker (22 of 22). And on 26.8 a result cut by `max_execution_time` in `break` mode has no marker (9 of 9) although the server reports success; 26.11 writes it. A client that treats absence as `E-STREAM-TRUNCATED` will raise on that silent truncation on 26.8, which is arguably right, and is L6's business as much as §9.4's.
9. *What no check here closes: a flipped bit, and a piece missing or repeated that keeps the count* (115 cells and their like). HTTP compression is not the checksum it looks like: Node verifies gzip's (it rejected 54 of 54 flipped bits), Chromium does not (0 of 54), and neither notices a compressed stream that stops at a flush point, which is where the server flushes. TLS is expected to make these faults impossible for anything that does not terminate it; that was not measured. The spec could say that integrity in transit is the transport security's job and not §9.4's.

**Evidence.** `experiments/E3/`: the README has the method, the machine, the wire bytes and every count; `results/tables.md` every table; `results/*.json` the rows; the scripts regenerate all of it against three servers in Docker. On a 4-core shared cloud container, Node 22.23.5 (undici 6.29.1) and Chromium 158, 26.8 and 26.11, tag header readable:

| | Cells | by a step | fetch rejected | hang | crash | **missed** | harmless |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| Transport faults, Node | 1 880 | 1 146 | 296 | 126 | 6 | 220 | 86 |
| Transport faults, Chromium | 2 108 | 1 273 | 296 | 144 | 0 | 249 | 146 |
| Server failures, Node | 300 | 283 | 1 | 0 | 0 | 16 | 0 |
| Server failures, Chromium | 150 | 143 | 1 | 0 | 0 | 6 | 0 |
| ArrowStream | 1 522 | 1 115 | 131 | 90 | 2 | 104 | 80 |
| RowBinary | 1 474 | 873 | 235 | 90 | 2 | 198 | 76 |
| JSON | 1 442 | 857 | 228 | 90 | 2 | 189 | 76 |

Of the 491 misses, a row count closed 228 (framed 92, buffered 64, a count column 72) and the row-width check 26; 115 are flipped bits nothing closed; 122 are in configurations that were given no count. 102 controls came back intact. The totals moved by a handful of cells across three runs, in resets and in compressed responses in Chromium.

**Consequences.**

- W4 (terminals and failure detection) has a harness: `proxy.mjs` injects every fault of the matrix, and `detect.mjs` is §9.4 as one reader took it. The plan says the proxy stays for the wire suite. No test is added by this change: there is no transport in `src/` to pin, and L6's check waits for M1C.
- The suite of §9.4's last sentence cannot be written to pass against the steps as they stand. It needs proposals 1, 3 and 6 at least, and a ruling on 5.
- §9.1's probe table is nearly right: the exception tag was present on every response and readable cross-origin; framing exists on the baseline and is not changeable under `readonly = 1`. It lacks `http_write_exception_in_output_format` and `send_progress_in_http_headers`, whose values change what a failure looks like and which the client may be unable to change.
- Node's `fetch` failed an internal assertion (`assert(!this.paused)` in undici 6.29.1's parser) on a 4 to 5 MB gzip response closed halfway without its terminator: 6 of 6 cells, three runs. It is an uncaught exception, so it ends a process that has no handler for it, and no library code can catch it. Chromium rejects the same cells. It is a runtime defect, noted here so that the wire suite does not mistake it for chdf's.
- These are measurements of plain HTTP/1.1 on loopback through one proxy that misbehaves on purpose. Not measured: TLS, HTTP/2, a real intermediary, ClickHouse Cloud, a cluster, Firefox and Safari, the other two framing formats. What would reopen this: a ClickHouse that sends a trailer or a checksum, a `fetch` that verifies compression checksums everywhere, or a baseline that moves.
