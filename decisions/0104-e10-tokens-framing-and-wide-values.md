# 0104: E10 — Bearer tokens (O-7), framed transfer threshold (O-9), URL multipart switch, and wide-value storage (O-15)

- **Date:** 2026-12-03
- **Status:** Adopted
- **Issues:** #21 (closes), #264 (live ClickHouse Cloud JWT bearer probe)
- **Evidence:** `experiments/E10/README.md`, `experiments/E10/bench.ts`, `experiments/E10/results.json`, `experiments/E12/README.md`

## Context

Experiment E10 (#21) resolves three M0 open questions — O-7 (which deployments accept bearer tokens), O-9 (when `JSONEachPacketBase64` framing's overhead outweighs its benefits), and O-15 (client storage for >64-bit decimals and fixed-width binary wire types) — together with the §9.2 `[HYP M0]` URL-to-multipart threshold.

## Measurement

`experiments/E10/bench.ts` ran against live ClickHouse `26.8.51.4` (`ch268`) and `26.11.6.4` (`chnew`) and measured Node.js wide-value storage with `--expose-gc`:

1. **O-7 (Bearer tokens):** Both self-managed servers accept Basic auth and `X-ClickHouse-User`/`X-ClickHouse-Key` (HTTP 200) and reject `Authorization: Bearer` with HTTP 403 / `Code: 516` (`'Bearer' HTTP Authorization scheme is not supported`), matching E12's probe on `play.clickhouse.com` (`26.12.1.396`). By contrast, E12 observed ClickHouse Cloud (`sql-clickhouse.clickhouse.com`, `26.11.1.1102`) parsing `Authorization: Bearer` as a JWT (`Code: 36` on a non-JWT token). Live Cloud JWT token issuance/acceptance remains tracked in #264 per decision 0075.
2. **O-9 (Framed vs. raw transfer):** Over a 4-column mixed query (`100` to `1,000,000` rows, 4.2 KB to 24.0 MB raw `ArrowStream`), `framing_output_format=JSONEachPacketBase64` adds ≤3 ms end-to-end up to 5,000 rows (122 KB raw) while providing in-band progress and exception packets. At 50,000 rows (1.20 MB raw), framed mode increases wire bytes by +34% and total time by 1.82–1.94× (+30–33 ms); at 1,000,000 rows (24.0 MB raw), it adds +8.0 MB on the wire and +231–369 ms end-to-end (~120 ms in JS base64+JSON unframing alone).
3. **§9.2 URL-to-multipart threshold:** `MULTIPART_THRESHOLD = 4096` bytes (`src/wire.ts`) keeps typical requests on query-string POSTs (e.g., 50-item `IN` list = 842 B URL) and switches large requests (400, 600, and 5,000 `IN`-list items) cleanly to `multipart/form-data` with a hoisted `query_id` parameter (57–58 B URL), returning HTTP 200 and exact counts on both 26.8 and 26.11 while staying safely beneath the 8 KB URL ceiling of common proxies and CDNs.
4. **O-15 (Wide values and fixed-width binary):** On 1,000,000 rows, contiguous little-endian `BigUint64Array` limb arrays (`storage: { kind: "wide", limbs, limbsPerValue: 2 | 4, signed }`) ingest in 0.00 ms (zero-copy over Arrow IPC buffers), take 16 MB for 128-bit values vs. +68.9 MB heap (670 ms ingest) for boxed `DecimalValue[]` and +466.2 MB heap (2,228 ms ingest) for eager `UUID` `string[]` (and +75.6 MB / 1,469 ms for eager `IPv6` `string[]`), keep 10,000-row sampled reads within ~1 ms of boxed arrays (3.6–6.4 ms), transfer as a single `ArrayBuffer` on `table.detach()`, and re-encode 100k `Decimal(38, 10)` rows via `encodeArrowStream()` in 2.50 ms.

## Decisions

1. **Close O-7:** Support HTTP Basic and `X-ClickHouse-User`/`X-ClickHouse-Key` across all deployments, and keep `Authorization: Bearer` strictly opt-in (`connect({ auth: { token } })`) for ClickHouse Cloud or JWT-configured servers that accept it. Do not probe or auto-negotiate Bearer auth on self-managed servers. Live Cloud JWT verification continues in #264.
2. **Close O-9:** Set the framed-transfer crossover at **~1 MB raw payload (~50,000 rows)**. Interactive terminals (`head`, `scalar`, `valueCounts`, bounded `collect`) may use `JSONEachPacketBase64` when `framing_output_format` is changeable; bulk streaming terminals (`stream()`, `toArrow()`) always use raw `ArrowStream` verified by §9.4 rule 6's IPC EOS walk.
3. **Finalize §9.2 URL threshold:** Replace `[HYP M0]` with the verified **4,096 B** encoded-URL switch to `multipart/form-data` (`MULTIPART_THRESHOLD = 4096` in `src/wire.ts`).
4. **Close O-15:** Standardize on contiguous little-endian `BigUint64Array` limb arrays (`storage: { kind: "wide", limbs, limbsPerValue: 2 | 4, signed }`) for `Int128`–`UInt256`, `Decimal(19..76, S)`, `UUID`, and `IPv6`, with lazy `bigint` / `DecimalValue` / formatted-string materialization on `.get(row)`. Store `FixedString(N)` as flat `{ kind: "utf8", offsets, bytes }` decoded lazily on access.

## Consequences

- `spec/spec.md` §6.3, §9.2, §9.6, §12.2, and §16 are updated to close O-7, O-9, and O-15 and replace the §9.2 `[HYP M0]` marker.
- `spec/contracts.ts` removes the `[OPEN O-15]` JSDoc tag from `ColumnStorage`'s `"wide"` variant (no runtime or type surface change).
- E10 (#21) is closed.
