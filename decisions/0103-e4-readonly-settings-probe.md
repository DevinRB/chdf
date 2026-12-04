# 0103: E4 — Settings under `readonly` 0, 1, and 2, and `http_wait_end_of_query`

- **Date:** 2026-12-03
- **Status:** Adopted
- **Issues:** #15 (closes), #264 (ClickHouse Cloud-specific profile overrides)
- **Evidence:** `experiments/E4/README.md`, `experiments/E4/probe.ts`, `experiments/E4/results.ch268.json`, `experiments/E4/results.chnew.json`

## Context

Spec §9.1 probes `system.settings` once per connection to learn which settings the active identity may modify (`toUInt8(readonly) = 0`), falling back cleanly when a setting is locked. Experiment E4 (#15) required verifying every setting `chdf` reads or sends under `readonly = 0`, `readonly = 1`, and `readonly = 2` against live ClickHouse servers. Per decision 0075 and owner ruling, self-managed baseline LTS (`26.8.51.4`) and latest (`26.11.6.4`) close E4 for core work, while ClickHouse Cloud-only settings profiles and constraints remain tracked in #264.

## Measurement

`experiments/E4/probe.ts` tested all 42 `system.settings` rows read or sent by `chdf` (plus the HTTP query-string parameter `wait_end_of_query`) against ClickHouse `26.8.51.4` and `26.11.6.4` under three dedicated users (`readonly = 0`, `readonly = 1`, `readonly = 2`). Every setting was mutated to a value strictly different from its default via both HTTP URL parameters and SQL `SETTINGS`:

- **0 of 42 discrepancies** between `system.settings.readonly` and live mutation acceptance across all three `readonly` levels on both servers:
  - `readonly = 0`: 42/42 `readonly = 0`, 42/42 accepted over HTTP and SQL, DDL allowed.
  - `readonly = 1`: 42/42 `readonly = 1`, 0/42 accepted (`Code: 164 READONLY`), DDL blocked.
  - `readonly = 2`: 42/42 `readonly = 0`, 42/42 accepted over HTTP and SQL, DDL blocked.
  - `query_id`, typed `param_*`, and `EXPLAIN ESTIMATE` succeeded under all three levels.
- **`wait_end_of_query` vs. `http_wait_end_of_query`:** `wait_end_of_query` does not exist in `system.settings` on ClickHouse 26.8 or 26.11 (SQL `SETTINGS wait_end_of_query = 1` fails with `Code: 115 UNKNOWN_SETTING`). The `system.settings` row is `http_wait_end_of_query` (`readonly = 0` under `readonly = 0/2`, `readonly = 1` under `readonly = 1`). Meanwhile, the HTTP URL alias `?wait_end_of_query=1` is accepted and buffers multi-block responses (`X-ClickHouse-Summary.result_rows = 500000` vs. `"0"` unbuffered) under all three `readonly` levels on both self-managed servers, while `?http_wait_end_of_query=1` fails with `Code: 164` under `readonly = 1`.

## Decision

1. **Rely on `system.settings.readonly` as authoritative for self-managed ClickHouse 26.8+.** `chdf`'s single batched probe in `src/probe.ts` (`toUInt8(readonly) = 0`) needs no per-setting trial writes on self-managed servers.
2. **Probe `http_wait_end_of_query` (with fallback to `wait_end_of_query`) in `src/probe.ts` and `src/transport.ts`.**
   - `FEATURE_SETTINGS` includes both `"http_wait_end_of_query"` and `"wait_end_of_query"` so real ClickHouse 26.8/26.11 servers report buffering capability while legacy/mock profiles remain compatible.
   - `createDirectTransport` checks `http_wait_end_of_query` first (falling back to `wait_end_of_query`) and sends the HTTP alias `wait_end_of_query=1` on buffered requests whenever that setting is changeable. Keeping it capability-gated restores server buffering on real `readonly = 0` and `readonly = 2` servers (fixing the probe miss discovered by E4) while remaining safe on restricted ClickHouse Cloud profiles such as `stream_reader` that enforce `Code: 164`.
3. **Update spec §9.1 and §9.4 rule 7** to record the measured `readonly = 0 / 1 / 2` capability table and the `http_wait_end_of_query` / `wait_end_of_query` distinction. ClickHouse Cloud-specific profile overrides stay in #264.

## Consequences

- `test/transport.test.ts` pins both the `http_wait_end_of_query` changeable (`readonly = 0 / 2`) and locked (`readonly = 1`) paths alongside the existing Cloud `stream_reader` test.
- E4 (#15) is closed; Cloud-only profile checks continue in #264 without blocking local/self-managed milestones.
