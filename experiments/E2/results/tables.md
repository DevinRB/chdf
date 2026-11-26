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

### Ratios to JSON (medians; above 1 means faster than JSON with exact values to `BigInt`)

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

### Peak memory of the first decode, MiB over the process with the payload loaded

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

### Payload, MB (10^6 bytes)

| Format | 10^5 rows: raw | gzip | 10^6 rows: raw | gzip |
| :-- | --: | --: | --: | --: |
| `JSONCompactEachRowWithNamesAndTypes`, projected | 22.1 | 8.0 | 221.9 | 80.5 |
| the same, unprojected (inexact; for comparison) | 22.5 | 8.2 | 225.9 | 82.0 |
| `RowBinaryWithNamesAndTypes` | 11.6 | 7.2 | 116.5 | 72.3 |
| `ArrowStream`, uncompressed, dictionaries | 12.1 | 6.5 | 120.6 | 64.6 |
| `ArrowStream`, engine defaults (LZ4 frame) | 9.3 | 7.1 | 92.6 | 70.4 |

### Decoder size, minified by esbuild

| Decoder | Minified, bytes | gzip, kB |
| :-- | --: | --: |
| rowbinary (this experiment) | 2855 | 1.52 |
| json columns (this experiment) | 2385 | 1.15 |
| batched strings (this experiment) | 814 | 0.45 |
| arrow framing walk (this experiment) | 849 | 0.46 |
| flechette, tableFromIPC only | 25723 | 9.45 |
| flechette, tableFromIPC + framing walk | 26567 | 9.76 |
| flechette, whole package | 50541 | 17.1 |
| apache-arrow, tableFromIPC only | 219425 | 50.7 |
| apache-arrow, whole package | 234732 | 54.7 |

### Headline

| Codec | Rows | Node, ms: columns / values | Chromium, ms: columns / values | Payload, MB: raw / gzip | Decoder, kB gzip |
| :-- | --: | --: | --: | --: | --: |
| JSON, exact values to `BigInt` | 10^5 | 333 / 450 | 214 / 338 | 22.1 / 8.0 | 1.15 |
| JSON, exact values left as text | 10^5 | 339 / 425 | 218 / 305 | 22.1 / 8.0 | 1.15 |
| RowBinary | 10^5 | 41.3 / 79.2 | 47.2 / 198 | 11.6 / 7.2 | 1.52 |
| RowBinary, batched strings | 10^5 | 44.7 / 78.1 | 49.9 / 80.9 | 11.6 / 7.2 | 1.52 + 0.45 |
| Arrow, Flechette | 10^5 | 1.23 / 102 | 1.10 / 149 | 12.1 / 6.5 | 9.45 |
| Arrow, Flechette, batched strings | 10^5 | 1.20 / 83.3 | 1.20 / 51.8 | 12.1 / 6.5 | 9.45 + 0.45 |
| Arrow, apache-arrow | 10^5 | 2.91 / 240 | 4.50 / 284 | 12.1 / 6.5 | 50.7 |
| JSON, exact values to `BigInt` | 10^6 | 2294 / 3681 | 2125 / 3343 | 221.9 / 80.5 | 1.15 |
| JSON, exact values left as text | 10^6 | 3222 / 4475 | 2132 / 2955 | 221.9 / 80.5 | 1.15 |
| RowBinary | 10^6 | 566 / 1498 | 443 / 2398 | 116.5 / 72.3 | 1.52 |
| RowBinary, batched strings | 10^6 | 454 / 1173 | 435 / 892 | 116.5 / 72.3 | 1.52 + 0.45 |
| Arrow, Flechette | 10^6 | 11.0 / 1060 | 4.20 / 2151 | 120.6 / 64.6 | 9.45 |
| Arrow, Flechette, batched strings | 10^6 | 4.44 / 963 | 6.40 / 903 | 120.6 / 64.6 | 9.45 + 0.45 |
| Arrow, apache-arrow | 10^6 | 21.9 / 2939 | 15.7 / 3481 | 120.6 / 64.6 | 50.7 |
