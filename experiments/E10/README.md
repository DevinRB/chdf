# E10: Tokens, framing, and wide values

Issue #21, milestone M0 (covering O-7, O-9, O-15, and the §9.2 URL-to-multipart threshold). Decision 0104 records what follows from this experiment.

## Questions

1. **O-7 (Bearer tokens):** Which ClickHouse deployments accept `Authorization: Bearer` tokens vs. HTTP Basic / `X-ClickHouse-User`+`X-ClickHouse-Key`?
2. **O-9 (Framed base64 transfer) & §9.2 URL-to-multipart threshold:** At what payload size does `framing_output_format=JSONEachPacketBase64` outweigh its interactive progress/exception benefits compared to raw `ArrowStream`? And does switching query-string POSTs to `multipart/form-data` above 4,096 B work cleanly on both 26.8 LTS and latest?
3. **O-15 (Wide values >64 bits & fixed-width binary wire types):** How do contiguous little-endian `BigUint64Array` limb arrays (`storage: { kind: "wide" }`) compare to eager boxed `bigint[]` / `DecimalValue[]` / `string[]` for `Decimal(38, 10)`, `Decimal(76, 20)`, `UUID`, and `IPv6`?

## Answers

| Question | Answer | Evidence |
| :-- | :-- | :-- |
| **O-7** (Bearer tokens) | **Self-managed ClickHouse refuses `Bearer` by default (`HTTP 403 / Code: 516`).** HTTP Basic and `X-ClickHouse-User`/`X-ClickHouse-Key` succeed everywhere (`HTTP 200`). Bearer auth is supported only on deployments configured with JWT/Bearer authentication (such as ClickHouse Cloud, where E12 observed JWT decoding on `sql-clickhouse.clickhouse.com` vs. `Code: 516` on `play.clickhouse.com`). Keep bearer auth opt-in via `connect({ auth: { token } })`; live Cloud JWT token issuance/acceptance remains tracked in #264. | Live probes on `ch268` (`26.8.51.4`), `chnew` (`26.11.6.4`), and E12 (`play.clickhouse.com`, `sql-clickhouse.clickhouse.com`) |
| **O-9** (Framed transfer crossover) | **~1 MB raw payload (~50,000 rows).** At 100–5,000 rows (4–122 KB raw), `JSONEachPacketBase64` adds ≤3 ms end-to-end while delivering in-band server progress and clean exception packets. At 50,000 rows (1.2 MB raw), framed mode is **1.82–1.94× slower** (+30–33 ms) with **+34% wire bytes**; at 1,000,000 rows (24 MB raw), it adds **+231–369 ms** (120 ms in JS base64+JSON unframing alone) and **+8.0 MB** wire bytes. Interactive terminals may use framed mode when supported; bulk `stream()` and `toArrow()` use raw `ArrowStream` (verified by §9.4 rule 6 IPC EOS walk). | Live 4-column transfer + `chdf` decode benchmarks on `ch268` and `chnew` |
| **§9.2 URL threshold** | **4,096 B (`MULTIPART_THRESHOLD = 4096`).** Below 4,096 B, requests stay on lightweight query-string POSTs; above 4,096 B (tested at 400, 600, and 5,000 `IN`-list parameters), `encodeHttpRequest` hoists `query_id` and moves SQL, settings, and `param_*` into `multipart/form-data`, returning HTTP 200 and exact counts on both 26.8 and 26.11 while staying below the 8 KB URL ceiling of common proxies/CDNs. | Live multipart checks on `ch268` and `chnew` |
| **O-15** (Wide values & fixed-width binary) | **Contiguous `BigUint64Array` limb arrays (`storage: { kind: "wide", limbs, limbsPerValue: 2 \| 4, signed }`) with lazy scalar materialization.** Zero-copy ingest (`0.00 ms` vs. `354–670 ms` boxed for 1M decimals, `1,469–2,228 ms` eager strings for 1M IPv6/UUID), **4.3–29× lower memory** (`16 MB` vs. `69 MB` for 1M `Decimal128`, `16 MB` vs. `466 MB` for 1M `UUID`), single-buffer transferable on `table.detach()`, and `2.5 ms` `toArrow()` encode for 100k `Decimal128` rows. `FixedString(N)` uses flat `{ kind: "utf8", offsets, bytes }` decoded lazily on access. | Microbenchmarks at 100k and 1M rows with `--expose-gc` |

## Method

| File | Role |
| :-- | :-- |
| `bench.ts` | Runs all three parts against live ClickHouse `26.8.51.4` and `26.11.6.4` plus `--expose-gc` Node benchmarks, writing `results.json` |
| `results.json` | Raw measurements for every server, transfer size, multipart check, and wide-storage benchmark |

```bash
node --expose-gc experiments/E10/bench.ts --ch268 http://127.0.0.1:28123 --chnew http://127.0.0.1:28141
```

**Machine.** Linux `6.18.57`, 2 vCPUs (`Intel(R) Xeon(R) CPU @ 2.30GHz`), 8 GB RAM, Node.js `v22.23.5`, measured `2026-12-04`. Transfer timings are the median of 3 measured runs after 1 warmup; wide-storage timings are the median of 5 measured runs after 1 warmup.

## Results

### Part 1 — O-7: HTTP authentication schemes

| Deployment | Version | Basic (`default:`) | `X-ClickHouse-User` / `Key` | `Authorization: Bearer` |
| :-- | :-- | :-- | :-- | :-- |
| Self-managed `ch268` | `26.8.51.4` | HTTP 200 | HTTP 200 | HTTP 403 (`Code: 516`, `'Bearer' HTTP Authorization scheme is not supported`) |
| Self-managed `chnew` | `26.11.6.4` | HTTP 200 | HTTP 200 | HTTP 403 (`Code: 516`, `'Bearer' HTTP Authorization scheme is not supported`) |
| `play.clickhouse.com` (E12) | `26.12.1.396` | HTTP 200 | HTTP 200 | `Code: 516` (scheme refused) |
| ClickHouse Cloud `sql-clickhouse.clickhouse.com` (E12) | `26.11.1.1102` | HTTP 200 | HTTP 200 | Attempts JWT decode (`Code: 36` on non-JWT token; live Cloud JWT token probe tracked in #264) |

### Part 2 — O-9: Framed `JSONEachPacketBase64` vs. raw `ArrowStream` and `RowBinaryWithNamesAndTypes`

4-column mixed query (`UInt64`, `Float64`, `Int32`, `LowCardinality(String)`), `output_format_arrow_compression_method=none`, `output_format_arrow_low_cardinality_as_dictionary=1`:

#### ClickHouse `26.8.51.4` (`ch268`)

| Rows | `arrow_raw` bytes / ms | `arrow_framed` bytes / ms (unframe ms) | `rowbinary_raw` bytes / ms (decode ms) | Framed / raw wire | Framed / raw time |
| --: | --: | --: | --: | --: | --: |
| 100 | 4.2 KB / 12.0 ms | 11.9 KB / 8.0 ms (0.0 ms) | 2.8 KB / 13.2 ms (1.3 ms) | 2.87× | 0.67× |
| 5,000 | 122.1 KB / 14.2 ms | 169.3 KB / 12.0 ms (0.0 ms) | 135.8 KB / 20.0 ms (4.0 ms) | 1.39× | 0.85× |
| 50,000 | 1.20 MB / 35.9 ms | 1.61 MB / 65.4 ms (7.2 ms) | 1.36 MB / 76.1 ms (20.1 ms) | 1.34× | 1.82× |
| 250,000 | 6.00 MB / 105.4 ms | 8.01 MB / 297.1 ms (33.5 ms) | 6.79 MB / 320.6 ms (106.2 ms) | 1.34× | 2.82× |
| 1,000,000 | 24.01 MB / 352.4 ms | 32.03 MB / 721.2 ms (119.7 ms) | 27.14 MB / 1,016.1 ms (376.0 ms) | 1.33× | 2.05× |

#### ClickHouse `26.11.6.4` (`chnew`)

| Rows | `arrow_raw` bytes / ms | `arrow_framed` bytes / ms (unframe ms) | `rowbinary_raw` bytes / ms (decode ms) | Framed / raw wire | Framed / raw time |
| --: | --: | --: | --: | --: | --: |
| 100 | 4.2 KB / 7.9 ms | 11.9 KB / 7.4 ms (0.1 ms) | 2.8 KB / 11.4 ms (0.3 ms) | 2.87× | 0.93× |
| 5,000 | 122.1 KB / 8.6 ms | 169.2 KB / 11.6 ms (0.8 ms) | 135.8 KB / 12.4 ms (2.0 ms) | 1.39× | 1.34× |
| 50,000 | 1.20 MB / 35.7 ms | 1.61 MB / 69.1 ms (5.8 ms) | 1.36 MB / 80.2 ms (28.2 ms) | 1.34× | 1.94× |
| 250,000 | 6.00 MB / 107.9 ms | 8.01 MB / 203.1 ms (28.9 ms) | 6.79 MB / 320.0 ms (94.6 ms) | 1.34× | 1.88× |
| 1,000,000 | 24.01 MB / 497.1 ms | 32.03 MB / 727.7 ms (119.8 ms) | 27.14 MB / 857.3 ms (365.1 ms) | 1.33× | 1.46× |

#### §9.2 URL-to-multipart threshold (`MULTIPART_THRESHOLD = 4096` B)

Identical on both `26.8.51.4` and `26.11.6.4`:

| `Array(String)` items | `multipart` | Final URL length | HTTP status | Returned `length()` |
| --: | :-- | --: | --: | --: |
| 50 | `false` | 842 B | 200 | 50 |
| 400 | `true` | 57 B (`?query_id=...`) | 200 | 400 |
| 600 | `true` | 57 B (`?query_id=...`) | 200 | 600 |
| 5,000 | `true` | 58 B (`?query_id=...`) | 200 | 5,000 |

### Part 3 — O-15: Wide limb arrays vs. boxed `bigint[]` / eager `string[]`

| Type (1,000,000 rows) | Limb / buffer ingest | Boxed / eager ingest | Limb buffer size | Boxed / eager heap delta | Limb 10k sample | Boxed 10k sample |
| :-- | --: | --: | --: | --: | --: | --: |
| `Decimal(38, 10)` (128-bit) | 0.00 ms | 670.16 ms (`DecimalValue[]`) | 16.0 MB | +68.87 MB (4.3×) | 5.92 ms | 5.15 ms |
| `Decimal(76, 20)` (256-bit) | 0.00 ms | 353.59 ms (`bigint[]`) | 32.0 MB | +49.04 MB (1.5× + 1M GC objects) | 3.57 ms | 2.80 ms |
| `UUID` (16 B fixed binary) | 0.00 ms | 2,227.89 ms (`string[]`) | 16.0 MB | +466.15 MB (29.1×) | 6.36 ms | — |
| `IPv6` (16 B fixed binary) | 0.00 ms | 1,469.43 ms (`string[]`) | 16.0 MB | +75.63 MB (4.7×) | — | — |

At 100,000 rows, `chdf`'s `encodeArrowStream()` re-encodes a wide `Decimal(38, 10)` column from `storage.limbs` in **2.50 ms** (zero copy of the limb buffer into Arrow IPC).
