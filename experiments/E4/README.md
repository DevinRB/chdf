# E4: Settings under each `readonly` level

Issue #15, milestone M0. Decision 0103 records what follows from this experiment.

**Hypothesis.** On self-managed ClickHouse 26.8 LTS and latest (26.11), `system.settings.readonly` accurately predicts which settings `chdf` may change over HTTP and SQL `SETTINGS` under `readonly = 0`, `readonly = 1`, and `readonly = 2`, filling in the capability probe model of spec §9.1. (ClickHouse Cloud-specific profile overrides — such as `stream_reader` and managed constraints — are tracked separately in #264 per decision 0075 and owner ruling.)

## Answer

**Confirmed — with one real probe bug uncovered and fixed.**

1. **Zero discrepancies between `system.settings.readonly` and live mutation acceptance across all 42 probed settings** on both ClickHouse `26.8.51.4` (baseline LTS) and `26.11.6.4` (newest):
   - **`readonly = 0`:** All 42 settings report `readonly = 0` and accept mutations via both HTTP query parameters and SQL `SETTINGS`. DDL is allowed.
   - **`readonly = 1`:** All 42 settings report `readonly = 1` and reject non-default values via both HTTP query parameters and SQL `SETTINGS` with `Code: 164 (READONLY)`. (Sending a value equal to the current default is silently treated as a no-op by ClickHouse, so the probe intentionally mutates every setting away from its default.) DDL is rejected.
   - **`readonly = 2`:** All 42 settings report `readonly = 0` and accept mutations via both HTTP query parameters and SQL `SETTINGS` identically to `readonly = 0`, while DDL remains blocked (`ddlAllowed = false`).
   - Across all three `readonly` levels (`0`, `1`, `2`), `query_id`, typed `param_<name>` substitutions (`SELECT {x:Int32}`), and `EXPLAIN ESTIMATE` are accepted on both servers.
2. **Real probe defect found: `wait_end_of_query` vs. `http_wait_end_of_query`.**
   - `wait_end_of_query` is **not** a row in `system.settings` on either 26.8 or 26.11 (`SELECT 1 SETTINGS wait_end_of_query = 1` fails with `Code: 115 UNKNOWN_SETTING`).
   - The canonical `system.settings` name is **`http_wait_end_of_query`** (`readonly = 0` under `readonly = 0` and `2`, `readonly = 1` under `readonly = 1`; passing `?http_wait_end_of_query=1` fails with `Code: 164` under `readonly = 1`).
   - Meanwhile, the HTTP query-string alias `?wait_end_of_query=1` is handled directly by ClickHouse's HTTP handler and **is accepted and genuinely buffers multi-block responses** (`X-ClickHouse-Summary.result_rows = 500000` vs. `"0"` unbuffered) under `readonly = 0`, `readonly = 1`, and `readonly = 2` on both self-managed servers (matching E12's observation on `play.clickhouse.com`).
   - Prior to E4, `src/probe.ts` probed only `"wait_end_of_query"` in `system.settings`, which returned zero rows on real ClickHouse 26.8/26.11 servers and caused `src/transport.ts` to omit `wait_end_of_query=1` even on `readonly = 0` and `readonly = 2` connections. Probing `http_wait_end_of_query` (with fallback to `wait_end_of_query` for legacy/mock profiles) restores buffering on `readonly = 0` and `2` while staying safe on restricted Cloud profiles such as `stream_reader` where `wait_end_of_query` may be rejected with `Code: 164`.

## Method

| File | Role |
| :-- | :-- |
| `users.xml` | Temporary ClickHouse `users.d` drop-in defining `e4_ro0` (`readonly=0`), `e4_ro1` (`readonly=1`), and `e4_ro2` (`readonly=2`) |
| `probe.ts` | Queries `system.settings` for all 43 names (`PROBED_SETTINGS` plus `http_wait_end_of_query`, `send_progress_in_http_headers`, `http_write_exception_in_output_format`), mutates each to a non-default value via both HTTP query parameters and SQL `SETTINGS`, checks `query_id` / `param_*` / `EXPLAIN ESTIMATE` / DDL, and runs a 500,000-row (~35 MB, multi-block) `RowBinaryWithNamesAndTypes` query unbuffered vs. `?wait_end_of_query=1` vs. `?http_wait_end_of_query=1` |
| `results.ch268.json` | Raw measurements on ClickHouse `26.8.51.4` |
| `results.chnew.json` | Raw measurements on ClickHouse `26.11.6.4` |

```bash
docker cp experiments/E4/users.xml ch268:/etc/clickhouse-server/users.d/e4_probe_users.xml
docker cp experiments/E4/users.xml chnew:/etc/clickhouse-server/users.d/e4_probe_users.xml
sleep 3
node experiments/E4/probe.ts --url http://127.0.0.1:28123 --name ch268
node experiments/E4/probe.ts --url http://127.0.0.1:28141 --name chnew
docker exec ch268 rm -f /etc/clickhouse-server/users.d/e4_probe_users.xml
docker exec chnew rm -f /etc/clickhouse-server/users.d/e4_probe_users.xml
```

**Machine.** Linux `6.18.57`, 2 vCPUs (`Intel(R) Xeon(R) CPU @ 2.30GHz`), 8 GB RAM, Node.js `v22.23.5`, measured `2026-12-04`.

## Results

Identical on both `ClickHouse 26.8.51.4` (`ch268`) and `ClickHouse 26.11.6.4` (`chnew`):

### Summary by `readonly` level

| Capability / check | `readonly = 0` | `readonly = 1` | `readonly = 2` |
| :-- | :-- | :-- | :-- |
| `system.settings` rows returned (of 42 real settings) | 42 (`readonly=0`) | 42 (`readonly=1`) | 42 (`readonly=0`) |
| Mismatches between `system.settings.readonly` and HTTP / SQL acceptance | **0 / 42** | **0 / 42** | **0 / 42** |
| HTTP URL non-default mutation accepted (42 real settings) | 42 / 42 | 0 / 42 (`Code: 164`) | 42 / 42 |
| SQL `SETTINGS` non-default mutation accepted (42 real settings) | 42 / 42 | 0 / 42 (`Code: 164`) | 42 / 42 |
| `query_id` HTTP param | accepted | accepted | accepted |
| `param_<name>` typed parameter substitution | accepted | accepted | accepted |
| `EXPLAIN ESTIMATE` | accepted | accepted | accepted |
| DDL (`CREATE TABLE`) | allowed | blocked | blocked |

### `wait_end_of_query` vs. `http_wait_end_of_query` (500,000-row multi-block query)

| Request parameter | `readonly = 0` | `readonly = 1` | `readonly = 2` |
| :-- | :-- | :-- | :-- |
| *(none — unbuffered)* | HTTP 200, `result_rows = 0` | HTTP 200, `result_rows = 0` | HTTP 200, `result_rows = 0` |
| `?wait_end_of_query=1` (HTTP alias; absent from `system.settings`, SQL `Code: 115`) | HTTP 200, `result_rows = 500000` | HTTP 200, `result_rows = 500000` | HTTP 200, `result_rows = 500000` |
| `?http_wait_end_of_query=1` (`system.settings` name) | HTTP 200, `result_rows = 500000` | HTTP 500, `Code: 164 (READONLY)` | HTTP 200, `result_rows = 500000` |

### Probed settings (all 42 present in `system.settings` on both 26.8 and 26.11)

| Group | Settings (default on 26.8 & 26.11) |
| :-- | :-- |
| Transport & wire | `framing_output_format` (`None`), `enable_http_compression` (`1`), `http_wait_end_of_query` (`0`), `cancel_http_readonly_queries_on_client_close` (`0`), `log_comment` (`""`), `send_progress_in_http_headers` (`0`), `http_write_exception_in_output_format` (`0`) |
| Arrow codec | `output_format_arrow_compression_method` (`lz4_frame`), `output_format_arrow_low_cardinality_as_dictionary` (`0`) |
| Query execution & caches | `use_query_cache` (`0`), `use_query_condition_cache` (`1`), `use_skip_indexes_on_data_read` (`1`), `join_use_nulls` (`0`) |
| Overflow modes (10) | `result_overflow_mode`, `read_overflow_mode`, `read_overflow_mode_leaf`, `timeout_overflow_mode`, `group_by_overflow_mode`, `sort_overflow_mode`, `join_overflow_mode`, `distinct_overflow_mode`, `set_overflow_mode`, `transfer_overflow_mode` (all `throw`) |
| Overflow limits (19) | `max_result_rows`, `max_result_bytes`, `max_rows_to_read`, `max_bytes_to_read`, `max_rows_to_read_leaf`, `max_bytes_to_read_leaf`, `max_execution_time`, `max_rows_to_group_by`, `max_bytes_before_external_group_by`, `max_rows_to_sort`, `max_bytes_to_sort`, `max_rows_in_join`, `max_bytes_in_join`, `max_rows_in_distinct`, `max_bytes_in_distinct`, `max_rows_in_set`, `max_bytes_in_set`, `max_rows_to_transfer`, `max_bytes_to_transfer` (all `0`) |

## E4-cloud: ClickHouse Cloud Playground (`#264`, `26.12.1.396`, `readonly = 1`)

Measured live against ClickHouse Cloud Playground (`https://play.clickhouse.com`, `play-us-v2`, user `play`, `readonly = 1`, ClickHouse `26.12.1.396`) on `2026-12-06`:

```bash
node experiments/E4/probe.ts --url https://play.clickhouse.com --name cloud --user play
```

Raw output is recorded in [`results.cloud.json`](./results.cloud.json).

### Findings & deltas vs. self-managed `26.8` / `26.11`

1. **`system.settings.readonly` remains 100% faithful under Cloud `CHANGEABLE_IN_READONLY` overrides (0 / 42 mismatches).**
   - Unlike self-managed `readonly = 1` (0 / 42 changeable), ClickHouse Cloud Playground marks two probed settings `CHANGEABLE_IN_READONLY` (`readonly = 0` in `system.settings`):
     - `framing_output_format` (default `None`) — accepted via both HTTP URL and SQL `SETTINGS`; `framing_output_format=JSONEachPacketBase64` streams framed packets cleanly over `RowBinaryWithNamesAndTypes` and `ArrowStream` + LZ4.
     - `use_query_cache` (default `0`) — accepted via both HTTP URL and SQL `SETTINGS`.
   - The remaining 40 real settings report `readonly = 1` and reject non-default values via both HTTP URL and SQL `SETTINGS` with `Code: 164 (READONLY)`.
   - `wait_end_of_query` behaves identically to self-managed: absent from `system.settings` (SQL `Code: 115`), accepted via HTTP URL (`200`), while `http_wait_end_of_query=1` fails with `Code: 164 (READONLY)`.
2. **Real `PROBE_SQL` defect uncovered and fixed: scalar subquery resets `max_result_rows` / `max_result_bytes` to `0`.**
   - ClickHouse Cloud Playground configures `max_result_rows = 1000000` and `max_result_bytes = 1000000000` (plus `max_rows_to_read = 20000000000`, `max_bytes_to_read = 1000000000000`, `max_execution_time = 60`, `max_bytes_before_external_group_by = 10000000000`).
   - Inside a scalar subquery (`SELECT (SELECT groupArray(...) FROM system.settings ...)`), ClickHouse executes with an inner `Context` that resets `max_result_rows` and `max_result_bytes` to `0`, hiding both limits from `L6/overflow` (`result_overflow_mode` truncation detection) and `conn.doctor()`.
   - Switching `PROBE_SQL` in `src/probe.ts` to a single top-level `SELECT version() AS server_version, timezone() AS server_timezone, groupArray((name, value, toUInt8(readonly))) AS settings_list FROM system.settings WHERE name IN (...)` preserves the exact 1-row, 3-column wire schema while returning the true outer-context `max_result_rows = 1000000` and `max_result_bytes = 1000000000`.
3. **`KILL QUERY` works under Cloud `readonly = 1`.**
   - `KILL QUERY WHERE query_id = '...' SYNC` returns `Code: 785 (NOTHING_TO_KILL)` rather than `Code: 164 (READONLY)`, confirming `capabilities.cancel = "kill-query"` is valid on Cloud `readonly = 1` when `cancel_http_readonly_queries_on_client_close = 0`.
4. **Cloud HTTP & RBAC details:**
   - Bare `POST /` with no query string redirects (`302`) to the `/play` web UI; `src/wire.ts` always places `query_id` on the URL (including multipart requests), preventing redirects.
   - `Access-Control-Expose-Headers` exposes all `X-ClickHouse-*` headers (`Query-Id`, `Summary`, `Server-Display-Name`, `Format`, `Timezone`, `Exception-Code`, `Exception-Tag`).
   - DDL fails with `Code: 497 (ACCESS_DENIED)` (RBAC) rather than `Code: 164 (READONLY)`.

| Check | Self-managed `readonly = 1` (26.8 / 26.11) | ClickHouse Cloud Playground `readonly = 1` (`26.12.1.396`) |
| :-- | :-- | :-- |
| Real settings in `system.settings` | 42 (`0` changeable) | 42 (`2` changeable: `framing_output_format`, `use_query_cache`) |
| Mismatches (`system.settings.readonly` vs. HTTP/SQL) | **0 / 42** | **0 / 42** |
| Top-level vs. scalar-subquery `max_result_rows` | `0` vs. `0` (default unlimited) | **`1000000`** vs. `0` (fixed in `src/probe.ts`) |
| `KILL QUERY` on nonexistent id | `785` (`NOTHING_TO_KILL`) | `785` (`NOTHING_TO_KILL`) |
| DDL (`CREATE TABLE`) | `164` (`READONLY`) | `497` (`ACCESS_DENIED`) |
| `?wait_end_of_query=1` / `?http_wait_end_of_query=1` | `200` / `164` | `200` / `164` |

## Not measured here

- **Custom paid ClickHouse Cloud tenant profiles** with non-default overflow modes (e.g., `stream_reader` with `read_overflow_mode = 'break'` where E12 observed `error 731` with `use_query_cache = 1`) require a provisioned paid Cloud service; `#264` remains available for any future paid-tenant profile measurements.
