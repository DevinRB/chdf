# E3: Mid-stream failure detection

Issue #14, milestone M0. Decision: `decisions/0015-mid-stream-failures.md`. Spec §9.4, §9.1, §9.5; law L6; open question O-10. It picks up where `experiments/E2` stopped: E2 had no server.

**Hypothesis** (spec §15). Every injected mid-stream failure is detected on every tier.

**Answer.** False as §9.4 is written. On ClickHouse 26.8 and 26.11, of 4 438 injected cells read with `fetch` in Node and in Chromium:

| | Cells |
| :-- | --: |
| caught by a step of §9.4 (step 1: 176, step 2: 102, step 3: 184, step 4: 2 383) | 2 845 |
| caught only because `fetch` rejected the read, which §9.4 does not list | 594 |
| the fault changed nothing the decoder is handed | 232 |
| the stream stalled and never ended; §9.4 has no clock | 270 |
| Node's `fetch` failed an internal assertion and would have ended the process | 6 |
| **accepted as a complete result, and it was not** | **491** |

- *A failure the server reports is detected* in every tier and codec, in both runtimes, with one exception: JSON when `http_write_exception_in_output_format = 1`, where the exception arrives as a row of the format and the response ends correctly (22 of 450 server cells, all of that kind).
- *What is accepted as complete* is never the server's doing alone. It is a response that an intermediary cut on a row boundary and ended correctly (RowBinary and JSON; never Arrow), a piece missing or repeated on a row, message, packet or chunk boundary, or a flipped bit.
- *A row count closes 254 of the 491*, and each tier but one has a count for free: the terminal `progress` packet under framing, `X-ClickHouse-Summary` under `wait_end_of_query=1`. Plain streaming has none; a `count() OVER ()` column gives it one at the price of the server holding the whole result. No check tried here catches a flipped bit that leaves the row count alone.
- *Over HTTP the server does not write the Arrow end-of-stream marker after a failure* (86 of 86 such responses on 26.8 and 26.11). E2 saw the embedded engine write it to a file.

Everything below is 26.8.47.5 and 26.11.2.4 unless a line says 26.3. The experiment began when 26.3 was the baseline; its results are kept as an older column and in the last section, and nothing in the answer rests on them.

## What was run

| File | Does |
| :-- | :-- |
| `wire.mjs` | One HTTP/1.1 request on a raw socket; the response as status, headers, each chunk, the zero chunk or its absence, trailers, how the connection ended |
| `server.mjs` | Part 1. Makes queries fail after rows began, in every codec and request variant, and records what arrived. Writes `results/server.json` |
| `proxy.mjs` | The fault-injecting proxy, `node:net` only |
| `detect.mjs` | §9.4's steps as written, in order, and the additional checks. Uses E2's Arrow framing walk and RowBinary decoder as they are |
| `matrix.mjs` | Parts 2 and 3. Every (tier, encoding, codec, fault, offset) through `fetch` in Node and in headless Chromium, judged by `detect.mjs`. Writes `results/matrix.json` |
| `cost.mjs` | What each way of closing a gap costs on a 2 000 000-row result. Writes `results/cost.json` |
| `sizes.mjs` | The checks, minified and gzipped as the `size` gate does it. Writes `results/sizes.json` |
| `report.mjs` | Prints `results/tables.md`: every table, including the ones summarised here |

```
docker run -d --name e3-ch268 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 38123:8123 clickhouse/clickhouse-server:26.8
docker run -d --name e3-chnew -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 38124:8123 clickhouse/clickhouse-server:latest
docker run -d --name e3-ch263 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 38125:8123 clickhouse/clickhouse-server:26.3
node experiments/E3/server.mjs       # 2 minutes, 924 requests
node experiments/E3/matrix.mjs       # 10 minutes, 5 230 cells; --node leaves Chromium out
node experiments/E3/cost.mjs         # 1 minute
node experiments/E3/sizes.mjs
node experiments/E3/report.mjs > experiments/E3/results/tables.md
```

Chromium comes from a Playwright already on the machine (`require("playwright")`); it is not a dependency of this directory or of the repository. Nothing here is imported by `src/`.

**Machine.** Intel Xeon @ 2.10 GHz, 4 cores, 16 GiB, Linux 6.18, a shared and loaded cloud container. Node 22.23.5, whose `fetch` is undici 6.29.1; Chromium 158.0.8127.36. Servers in Docker on the same host, reached over loopback. Nothing counted here is a time, with two exceptions that are marked: a stall is declared after 4 000 ms without a byte (loopback answers in milliseconds), and section 6 quotes wall-clock times for their order of magnitude only.

**Repeatability.** The matrix was run three times. The totals moved by a handful of cells between runs, all of them in cells where what is delivered before the error depends on timing: resets, and compressed responses in Chromium. Which class a fault falls in did not move. Of the 924 requests of part 1, one differed between two runs: a `throwIf` under the default thread count that once failed before its first row and came back as HTTP 500.

## 1. What the server sends when a query fails after rows began

924 requests: three servers, three codecs (`ArrowStream`, `RowBinaryWithNamesAndTypes`, `JSONCompactEachRowWithNamesAndTypes`, the formats §9.3 names), ten situations, thirteen request variants. Every row is in `results/tables.md` §2.

**The failures.** `throwIf` at row 150 000 of 200 000; `max_memory_usage` exceeded at that row; `max_result_rows` with `result_overflow_mode = 'throw'`; `max_execution_time = 1` on a query that sleeps; `KILL QUERY` from a second connection after 1.2 s; and, for contrast, an unknown table (fails before any row), the two `break` overflow modes (the server stops and calls it success) and no failure.

**Streaming, no special setting.** All five failures, all three codecs, all three servers:

```
HTTP/1.1 200 OK
X-ClickHouse-Summary: {... "result_rows":"0" ...}        written before the first row; never right
X-ClickHouse-Exception-Tag: nppgaebgshhawaqs             on every response, failed or not
Transfer-Encoding: chunked
                                                          no X-ClickHouse-Exception-Code
<the rows of every block that was complete, in whole chunks>
\r\n__exception__\r\n
nppgaebgshhawaqs\r\n
Code: 395. DB::Exception: Value passed to 'throwIf' function is non-zero: ... (version 26.8.47.5 (official build))\n
291 nppgaebgshhawaqs\r\n
__exception__\r\n
<the connection closes: FIN. No zero chunk, no trailers.>
```

- The length line counts the message with its newline. 240 exception blocks were seen; 240 were well formed with a correct length.
- The chunked body is **not terminated**. That, not the block, is what the HTTP layer says, and `fetch` rejects on it (section 3).
- The rows before the block end on a block boundary: the last block is not sent in part.
- `ArrowStream`: the bytes before the block end exactly after a record batch message, **with no end-of-stream marker**.
- No trailers in any of the 924 responses; the tag header in all 924; every connection ended by FIN.

**What each setting changes.**

| Request | A failure after rows began arrives as | A `readonly = 1` identity can ask for it |
| :-- | :-- | :-- |
| `wait_end_of_query=1` (URL parameter) | A real HTTP error: 500, or 408 for the timeout; `X-ClickHouse-Exception-Code`; the body is the bare exception text; chunked and terminated. On success `X-ClickHouse-Summary` has the right `result_rows` | yes |
| `buffer_size=N` (URL parameter) | The same as above when the result fits in `N`; no effect when it does not (checked by hand: a 4.1 MB result with 1 MB and 3 MB buffers streamed and failed with HTTP 200) | yes |
| `http_wait_end_of_query`, `http_response_buffer_size` (the same two, as settings) | — | no: `READONLY` |
| `http_write_exception_in_output_format=1` | Arrow and RowBinary: no change. **JSON: the exception is a row of the format, `["Code: 395. DB::Exception: ..."]`, one cell wide; no block; the chunked body is terminated correctly.** Default `0` on all three servers | no |
| `send_progress_in_http_headers=1` | Streaming: no change. With `wait_end_of_query=1`, when a progress header has gone out before the failure (the timeout, the kill): **HTTP 200 with `X-ClickHouse-Exception-Code` set**, the body the bare exception text, terminated. The status line had already been sent | no |
| `Accept-Encoding` (HTTP compression; `enable_http_compression` is `1` by default) | Two outcomes, by whether compressed output had been flushed. Flushed: HTTP 200, the block inside the compressed stream, the compressed stream finished properly, the chunked body not terminated. Not flushed (RowBinary and JSON under the timeout and the kill): **HTTP 500 or 408 with the code header, and a body that is the compressed rows so far followed by the bare exception text** | it cannot turn it off |
| `framing_output_format=JSONEachPacketBase64` (26.8 and 26.11; 26.3 has no such setting) | HTTP 200; the last packet is `{"packet":"exception","exception":"Code: ..."}`; **the chunked body is terminated correctly**. A success ends in a `progress` packet whose `result_rows` is right | no |
| a `readonly = 1` identity, nothing else | As streaming above | — |

Under `readonly = 1` a setting in the URL is refused unless it repeats the value already in force; `wait_end_of_query`, `buffer_size`, `query_id` and `default_format` are accepted because they are parameters of the HTTP handler and not settings (`results/tables.md` §1).

**Not failures by the server's account.** With an overflow mode of `break` the response is HTTP 200, terminated, with no exception anywhere: the rows simply stop. That is L6's subject (§9.5), not §9.4's. `http_send_timeout = 2` with a reader that stopped reading for 8 s produced no failure on any server: the whole response arrived afterwards.

**The Arrow marker over HTTP** (`results/tables.md` §3; O-10).

| Response | 26.8 | 26.11 | 26.3 |
| :-- | :-- | :-- | :-- |
| No failure | marker, 13 of 13 | marker, 13 of 13 | marker, 11 of 11 |
| Failed after rows began (HTTP 200) | no marker, 43 of 43 | no marker, 43 of 43 | no marker, 33 of 33 |
| `max_result_rows`, overflow `break` | marker, 11 of 11 | marker, 11 of 11 | marker, 9 of 9 |
| `max_execution_time`, overflow `break`, not framed | **no marker, 9 of 9** | marker, 9 of 9 | no marker, 9 of 9 |
| `max_execution_time`, overflow `break`, framed | marker, 2 of 2 | marker, 2 of 2 | — |

So over HTTP the marker's absence does mean the result is not whole, in every case seen. Its presence does not mean the result is whole: a result cut by `max_result_rows` in `break` mode has it.

## 2. The injected failures

**Tiers.** *Stream*: the default, steps 3 and 4 of §9.4. *Framed*: `framing_output_format=JSONEachPacketBase64`, step 2. *Buffered*: `wait_end_of_query=1`, step 5. Each with no HTTP compression and with gzip; streaming also with zstd in Chromium, which is what Chromium gets when left alone (it sent `Accept-Encoding: gzip, deflate, br, zstd`, and to that header the server answers in zstd, checked by hand; Node sent `gzip, deflate` and got gzip; Node 22's `fetch` does not ask for zstd).

**The response.** 10 000 rows of `(UInt64, String, Float64)` in blocks of 1 000, one thread, Arrow without its own compression as §9.3 prefers: 11 to 13 chunks, 0.3 to 0.5 MB.

**The proxy** forwards each distinct request to the server once, keeps the response exactly as the server chunked it, and answers each cell from that copy with one fault. Offsets are into the response body as it is on the wire, so into the compressed bytes when the response is compressed.

| Fault | What the proxy does |
| :-- | :-- |
| clean close | the wire up to the offset, then FIN. Also: `0\r\n` sent and the last `\r\n` not; one character of a chunk-size line |
| reset | the same, then RST |
| stall | the same, then nothing |
| truncated, ended correctly | the body up to the offset, then a correct zero chunk, as an intermediary that swallowed an upstream error would send |
| one bit flipped | everything else intact and ended correctly |
| a piece missing, a piece repeated | one server chunk; 4 096 bytes from the middle; one row, one record batch message, one packet; ended correctly |

**Offsets**, by codec: the first byte; inside the header; inside a row or a message body; exactly on a row boundary inside a block; on a row boundary between two blocks, which is also a chunk boundary; on a message boundary; between a message's metadata and its body; inside a length prefix (Arrow) or on either side of one (RowBinary's is one byte); just before and inside the Arrow marker; on a packet boundary, inside a packet, before and inside the terminal packet; one byte before the end; the start of the last chunk; after the last byte and before the zero chunk; and, compressed, the middle, a server chunk boundary, and the last eight, four and one bytes.

**The server's failure with an intermediary on top.** The `throwIf` response of section 1 through the proxy: as it is; ended correctly; cut where the exception block begins, inside its opening line, after its tag, inside its closing line; a bit flipped in its tag and in its length line.

**Server failures without the proxy.** The five failures of section 1 read with `fetch` straight from the server, in each tier, with `http_write_exception_in_output_format=1`, and buffered with progress headers. Chromium does this cross-origin.

**Controls.** Every configuration with no fault, and a result whose last value is shaped like an exception block. 102 controls; 102 came back intact with the tag header readable.

**Judging a cell.** `detect.mjs` applies the steps in order to what the client holds. Where the text of §9.4 leaves room, the reading is in that file's header; two matter. Step 2 as written asks only for an `exception` packet, so a framed stream with no terminal packet passes it. Step 4 for Arrow is E2's framing walk, the stricter of the two readings O-10 allows. A cell is then:

- *step n*: that step fired on the bytes delivered, whether or not `fetch` also rejected;
- *fetch rejected*: no step fired, and the read threw. §9.4 does not say this is a failure;
- *hang*: no byte for 4 s and the stream had not ended;
- *intact*: no step fired and the decoder is handed exactly the bytes of the right answer;
- **MISSED**: no step fired, nothing threw, and the bytes are not the right answer. The client would return them as complete.

Each cell is judged twice, with `X-ClickHouse-Exception-Tag` readable and without.

## 3. What `fetch` itself reports

`results/tables.md` §5d. This is what §9.4 leaves out and most of the detection rests on.

| | Node | Chromium |
| :-- | :-- | :-- |
| The server's own failure: HTTP 200, no zero chunk | rejects, 52 of 52: `TypeError: terminated` | rejects, 22 of 22: `TypeError: network error` |
| Clean close before the zero chunk, at any offset, including inside the terminator | rejects, 480 of 480 | rejects, 546 of 546 |
| Reset | rejects, 396 of 396 | rejects, 450 of 450 |
| Truncated and ended correctly | resolves, 354 of 354 | resolves, 402 of 402 |
| A bit flipped, a piece missing or repeated, no compression | resolves, all | resolves, all |
| A bit flipped under gzip | rejects, 54 of 54 (`Z_DATA_ERROR`): the checksum is verified | **resolves, 54 of 54**: the gzip checksum and length are not verified |
| A bit flipped under zstd | — | rejects 12 of 18; the other 6 fail step 4 |
| A gzip stream cut on a server chunk boundary and ended correctly | **resolves** | **resolves** |

Three things follow that are not in §9.4.

1. **The exception block is often not delivered.** The block is the tail of a body that `fetch` treats as a network error, and the tail can be withheld. Reading straight from the server, Node with no compression delivered it every time (30 of 30 cells: step 3). Node under gzip delivered it in 1 of 38: the other cells show a body that ends inside a row or a message, or exactly on a row (there only the rejection tells). Chromium, with the compression it chose for itself, delivered it in 31 of 38. Through the proxy, with no compression, Chromium delivered it in 3 of 6. So tag mode names the failure when the tail arrives; it is not what detects it.
2. **HTTP compression is not a checksum.** Node verifies gzip's; Chromium does not. Neither notices a compressed stream that stops at a flush point, and the server flushes at every block.
3. **Node's `fetch` can end the process.** The 4 to 5 MB failed response under gzip, closed halfway: undici fails `assert(!this.paused)` in its parser as an uncaught exception, 6 of 6 cells in each of three runs. Chromium rejects the same cells. A library cannot catch this; the harness here did, with a process-level handler.

## 4. The matrix

26.8 and 26.11; the tag header readable. `results/tables.md` §5 has it by tier, encoding, codec and runtime.

| Part | Runtime | Cells | step 1 | step 2 | step 3 | step 4 | fetch rejected | hang | crash | **MISSED** | intact |
| :-- | :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| transport | Node | 1 880 | · | 6 | 54 | 1 086 | 296 | 126 | 6 | 220 | 86 |
| transport | Chromium | 2 108 | · | 6 | 48 | 1 219 | 296 | 144 | · | 249 | 146 |
| server | Node | 300 | 112 | 60 | 51 | 60 | 1 | · | · | 16 | · |
| server | Chromium | 150 | 64 | 30 | 31 | 18 | 1 | · | · | 6 | · |
| **all** | | **4 438** | 176 | 102 | 184 | 2 383 | 594 | 270 | 6 | **491** | 232 |

Chromium has more cells because it has the zstd configurations. With the tag header unreadable, 42 of the 184 step-3 cells become step 4 and nothing becomes a miss; and 4 controls become false alarms (below).

**By codec** (all parts, both runtimes):

| Codec | Cells | by a step | fetch rejected | hang | crash | **MISSED** | intact |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| ArrowStream | 1 522 | 1 115 | 131 | 90 | 2 | 104 | 80 |
| RowBinary | 1 474 | 873 | 235 | 90 | 2 | 198 | 76 |
| JSON | 1 442 | 857 | 228 | 90 | 2 | 189 | 76 |

**By failure class**, a complete response damaged in transit (`results/tables.md` §5c):

| Failure | Encoding | ArrowStream: missed of cells | RowBinary | JSON |
| :-- | :-- | --: | --: | --: |
| clean close | any | 0 of 354 | 0 of 342 | 0 of 330 |
| reset | any | 0 of 294 | 0 of 282 | 0 of 270 |
| stall | any | hangs, 90 of 90 | hangs, 90 of 90 | hangs, 90 of 90 |
| truncated, ended correctly | identity | **0 of 152** | 36 of 140 | 36 of 128 |
| truncated, ended correctly | compressed | 0 of 112 | 8 of 112 | 8 of 112 |
| one bit flipped | identity | 36 of 84 | 48 of 72 | 28 of 60 |
| one bit flipped | compressed | 4 of 42 | 2 of 42 | 1 of 42 |
| a piece missing | identity | 28 of 52 | 40 of 52 | 28 of 52 |
| a piece missing | compressed | 4 of 28 | 2 of 28 | 2 of 28 |
| a piece repeated | identity | 28 of 48 | 44 of 48 | 32 of 48 |
| a piece repeated | compressed | 4 of 28 | 10 of 28 | 8 of 28 |

Read across: a cut is always caught, by the format or by `fetch`, unless something ended the chunked stream correctly after it; then Arrow's marker still catches it and the row formats have nothing. Anything that leaves the framing whole (a missing or repeated batch, row or packet; a bit inside a value) passes every codec.

**Server failures** (`results/tables.md` §5a). 450 cells; 428 detected. In the stream tier with no compression in Node, step 3 every time. Wherever compression is on, a mix of step 1 (the failure came before the first flush), step 3 and step 4, by what was delivered. Framed: step 2, 90 of 90. Buffered: step 1, 90 of 90. Buffered with progress headers: step 1 for 54 and **step 4 for 36**: those are HTTP 200 with `X-ClickHouse-Exception-Code` set, which step 1 as written does not look at; they are caught as a broken stream and would be reported as `E-STREAM-TRUNCATED` and not as the server's error. The 22 misses are all JSON with `http_write_exception_in_output_format=1`.

**Node and Chromium on the same cell** (`results/tables.md` §5e). They agree on whether a cell is caught except:

| Cell | Node | Chromium |
| :-- | :-- | :-- |
| gzip, a bit flipped in the middle | caught (checksum) | missed |
| gzip, a whole server chunk missing or repeated | caught (checksum) | missed |
| gzip, a bit flipped in the checksum or the length | caught | intact (ignored) |
| gzip, the whole stream sent twice | missed (both members decoded: every row twice) | intact (the second ignored) |
| the 4 to 5 MB failed response under gzip, closed halfway | crash | caught |

Otherwise they differ only in which step fires: Chromium more often has no tail, so step 4 or the rejection where Node has step 3.

**Controls.** With the tag header unreadable, step 3 by structure raised a false alarm on the RowBinary result whose last value was shaped like a block (4 of 4 cells). With the header readable, none. Cross-origin, straight to the server, Chromium could read the tag header in 210 of 210 responses: both servers send `Access-Control-Expose-Headers` naming it, and `Access-Control-Allow-Origin: *`, when the request has an `Origin`. It could not read `Content-Encoding`.

## 5. What closes each class, and what is left

`results/tables.md` §6 lists every cell not caught, with the first additional check that catches it.

| Class | Cells | Closed by | Cost |
| :-- | --: | :-- | :-- |
| The stream stalls | 270 hangs | A clock: no byte for a stated time | A timer. A number someone has to choose |
| `fetch` rejects and no step fires | 594 | Saying so in §9.4: a rejected read is a failure | None |
| Framed: cut on a packet boundary and ended correctly; a packet missing or repeated; the exception packet swallowed | 92 | The stream must end in a `progress` packet, and its `result_rows` must be the rows received | 0.55 kB for the whole packet reader; +33 % on the wire (base64); 26.8 and later; the setting must be changeable |
| Buffered: cut on a row boundary and ended correctly; a piece missing or repeated | 64 | Rows received against `result_rows` of `X-ClickHouse-Summary`, which is right only under `wait_end_of_query=1` | The server holds the result before the first byte; the header must be readable; allowed under `readonly = 1` |
| Stream: the same | 72 of the 104 in the count-column configuration | Rows received against a `count() OVER ()` column | The server holds the whole result in memory: 134 to 147 MB against 6 to 24 MB for a 73 to 79 MB result; +8 bytes a row; changes the SQL sent |
| JSON, the exception as a row | 26 | Every row as wide as the names line | A comparison per row. **Does not close it for a result of one String column** (4 cells): there the row is indistinguishable from data |
| Arrow: a cut ended correctly | 0 missed | Already step 4: the framing walk, 0.46 kB | — |
| A flipped bit that leaves the row count alone | 115 | **Nothing tried here** | — |
| The configurations that were given no count: plain and compressed streaming (102), and the server's failure with its block or exception row swallowed by an intermediary that ends the stream correctly (20) | 122 | The same row count, where the tier has one. Not run in those configurations | as above |

The matrix again, tier by tier, with that tier's check (no compression; `results/tables.md` §6b):

| Tier | Cells | Missed by §9.4 | Closed by the tier's check | Still missed |
| :-- | --: | --: | --: | :-- |
| stream | 540 | 116 | 0: it has no check | 116 |
| stream, with a count column | 540 | 104 | 72 | 32, all flipped bits |
| buffered | 540 | 92 | 60 | 32, all flipped bits |
| framed | 492 | 72 | 64 | 8, all flipped bits |
| the server's failure, then an intermediary | 144 | 8 | 0 | 8 |
| the same, framed | 60 | 8 | 8 | 0 |

The count column never met a failing query here: `count() OVER ()` makes the server finish the result before it sends a row, so a failure in the query arrives as a real HTTP error, as under buffering. That is inference from how the window is computed, not a cell of the matrix.

**Code size** (`results/sizes.json`; esbuild as the `size` gate, gzip): the exception block by tag and by structure 0.44 kB; the Arrow framing walk 0.46 kB, with a row count from it 0.60 kB; the framed packet reader with its terminal-packet check 0.55 kB.

## 6. What closing costs the server

`results/cost.json`, `results/tables.md` §7. 2 000 000 rows, one thread. Memory is the server's `memory_usage`; the times are wall-clock medians of three on a shared machine and are for order only.

| Way (26.8, RowBinary) | Body on the wire | Server memory | ms to headers | ms to the end |
| :-- | --: | --: | --: | --: |
| streamed | 72.8 MB | 24.3 MB | 7 | 382 |
| `wait_end_of_query=1` | 72.8 MB | 26.4 MB | 259 | 546 |
| `count() OVER ()` | 88.8 MB | 146.5 MB | 85 | 472 |
| `framing_output_format=JSONEachPacketBase64` | 97.1 MB | 19.3 MB | 37 | 851 |

26.11 and Arrow are the same picture. `wait_end_of_query` shows little memory because a result larger than `buffer_size` is spooled outside the query's memory account; where it goes was not measured.

## 7. 26.3, below the baseline

26.3.71.3 has no `framing_output_format`. In everything else measured it behaves as 26.8 does, including the missing Arrow marker after a timeout in `break` mode. On the cells both ran (`results/tables.md` §8): transport, 61 missed of 498 on 26.3 against 63 of 494 on 26.8; server, 11 of 180 on both.

## Not measured

- **TLS.** Everything is plain HTTP on loopback. Over HTTPS a flipped bit, a missing piece and a repeated piece cannot be made by anything that does not terminate TLS, and a cut is reported by the TLS layer. That is what is expected to close the last class in practice, and it is not measured here. An intermediary that terminates TLS (a load balancer, a CDN) is the proxy of this experiment.
- **HTTP/2 and HTTP/3**, where a stream ends with a frame flag and not a zero chunk. ClickHouse answered HTTP/1.1; a proxy in front of it may not.
- **A real intermediary.** The "truncated, ended correctly" fault is what a buggy one would do. Whether nginx, an AWS load balancer or ClickHouse Cloud's front end does it was not tested.
- **ClickHouse Cloud**, and a cluster: `Distributed` queries, a replica dying mid-stream.
- **The server process dying** (kill -9, out of memory). On the wire that is the reset or the clean close of the matrix.
- **Firefox and Safari.** Chromium only.
- **`EventStream` and `JSONEachPacketString` framing.** Seen to end the same way; only `JSONEachPacketBase64` went through the matrix.
- **Arrow with its own LZ4 or ZSTD buffers** (the server default). The framing is the same; whether a decoder notices a damaged compressed buffer was not tried.
- **A checksum.** No server-side checksum of the result was tried; none is offered by the HTTP interface that was found.
- **The library's transport.** There is none yet. `detect.mjs` is §9.4 as an experiment reads it.
