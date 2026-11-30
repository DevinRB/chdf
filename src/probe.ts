// Capability probe and doctor report (spec §9.1, §9.5).
// Probes behaviour (never version numbers) in one batched metadata request
// returning RowBinaryWithNamesAndTypes.

import type {
  Capabilities,
  Codec,
  DoctorReport,
  OverflowMode,
  OverflowState,
  SettingState,
} from "../spec/contracts.ts";
import { getArrowCodec } from "./codec.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";

/** Overflow mode -> [settingName, limitSettingNames]. */
const OVERFLOW_SPEC: readonly (readonly [OverflowMode, string, readonly string[]])[] = [
  ["result", "result_overflow_mode", ["max_result_rows", "max_result_bytes"]],
  ["read", "read_overflow_mode", ["max_rows_to_read", "max_bytes_to_read"]],
  ["read_leaf", "read_overflow_mode_leaf", ["max_rows_to_read_leaf", "max_bytes_to_read_leaf"]],
  ["timeout", "timeout_overflow_mode", ["max_execution_time"]],
  ["group_by", "group_by_overflow_mode", ["max_rows_to_group_by", "max_bytes_before_external_group_by"]],
  ["sort", "sort_overflow_mode", ["max_rows_to_sort", "max_bytes_to_sort"]],
  ["join", "join_overflow_mode", ["max_rows_in_join", "max_bytes_in_join"]],
  ["distinct", "distinct_overflow_mode", ["max_rows_in_distinct", "max_bytes_in_distinct"]],
  ["set", "set_overflow_mode", ["max_rows_in_set", "max_bytes_in_set"]],
  ["transfer", "transfer_overflow_mode", ["max_rows_to_transfer", "max_bytes_to_transfer"]],
];

const FEATURE_SETTINGS: readonly string[] = [
  "framing_output_format",
  "output_format_arrow_compression_method",
  "output_format_arrow_low_cardinality_as_dictionary",
  "enable_http_compression",
  "use_query_cache",
  "cancel_http_readonly_queries_on_client_close",
  "log_comment",
  "wait_end_of_query",
  "join_use_nulls",
  "use_query_condition_cache",
  "use_skip_indexes_on_data_read",
];

export const PROBED_SETTINGS: readonly string[] = [
  ...FEATURE_SETTINGS,
  ...OVERFLOW_SPEC.flatMap(([, mode, limits]) => [mode, ...limits]),
];

/** Single batched probe SQL (§9.1): version, timezone, and every probed setting with its readonly flag. */
export const PROBE_SQL =
  `SELECT version() AS server_version, timezone() AS server_timezone, ` +
  `(SELECT groupArray((name, value, toUInt8(readonly))) FROM system.settings WHERE name IN (${PROBED_SETTINGS.map((s) => `'${s}'`).join(", ")})) AS settings_list ` +
  `FORMAT RowBinaryWithNamesAndTypes`;

export interface ProbeHeaders {
  readonly headersReadable: boolean;
  readonly exceptionTag: boolean;
  readonly summaryReadable: boolean;
}

/** Parse response headers from the probe request to detect CORS header visibility (§9.1). */
export function inspectProbeHeaders(headers: Headers): ProbeHeaders {
  const hasTag = headers.get("x-clickhouse-exception-tag") !== null;
  const hasSummary = headers.get("x-clickhouse-summary") !== null;
  const hasTz = headers.get("x-clickhouse-timezone") !== null;
  const hasQueryId = headers.get("x-clickhouse-query-id") !== null;
  return {
    headersReadable: hasTag || hasSummary || hasTz || hasQueryId,
    exceptionTag: hasTag,
    summaryReadable: hasSummary,
  };
}

/** Build `Capabilities` from raw probe RowBinary bytes and observed headers. */
export function buildCapabilities(bytes: Uint8Array, headers: ProbeHeaders, multiReplica: boolean | "unknown" = "unknown"): Capabilities {
  const decoded = decodeRowBinaryRaw(bytes);
  const serverVersion = decoded.rows > 0 ? String(decoded.columns[0]!.readValue(0)) : "unknown";
  const serverTimeZone = decoded.rows > 0 ? String(decoded.columns[1]!.readValue(0)) : "UTC";
  const rawSettings = (decoded.rows > 0 ? decoded.columns[2]!.readValue(0) : []) as readonly (readonly [string, string, number])[];

  const byName = new Map<string, SettingState>();
  for (const [name, value, readonlyFlag] of rawSettings) {
    byName.set(name, Object.freeze({ name, value, changeable: readonlyFlag === 0 }));
  }

  const settings = Object.freeze([...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
  const get = (name: string): SettingState | undefined => byName.get(name);
  const canChange = (name: string): boolean => get(name)?.changeable === true;

  const framedResponses = canChange("framing_output_format");
  const httpCompression = canChange("enable_http_compression") || get("enable_http_compression")?.value === "1";
  const dictionaryEncoding = canChange("output_format_arrow_low_cardinality_as_dictionary") || get("output_format_arrow_low_cardinality_as_dictionary")?.value === "1";
  const serverQueryCache = canChange("use_query_cache");
  const cancelSetting = get("cancel_http_readonly_queries_on_client_close");
  const cancel: Capabilities["cancel"] =
    cancelSetting && (cancelSetting.value === "1" || cancelSetting.changeable) ? "on-disconnect" : "kill-query";

  // Select default codec based on whether chdf/arrow is loaded and whether Arrow compression is changeable (§9.3).
  let codec: Codec = "row_binary";
  const arrow = getArrowCodec();
  if (arrow) {
    const arrowComp = get("output_format_arrow_compression_method");
    if (arrowComp?.changeable || arrowComp?.value === "none") codec = "arrow_uncompressed";
    else if (arrowComp?.value === "zstd") codec = arrow.supportsCompression?.("zstd") ? "arrow_zstd_worker" : "row_binary";
    else codec = arrow.supportsCompression?.("lz4") ? "arrow_lz4_worker" : "row_binary";
  }

  const overflow: OverflowState[] = OVERFLOW_SPEC.map(([mode, settingName, limitNames]) => {
    const st = get(settingName);
    const value = st?.value ?? "throw";
    const changeable = st?.changeable ?? false;
    // Pick the first non-zero finite limit configured on this mode.
    let limit: string | null = null;
    for (const ln of limitNames) {
      const lv = get(ln)?.value;
      if (lv !== undefined && lv !== "" && lv !== "0" && lv !== "0.0") {
        limit = lv;
        break;
      }
    }
    // `canTruncate`: mode returns partial results (not "throw"), has a finite limit, and cannot be overridden to "throw".
    const canTruncate = value !== "throw" && limit !== null && !changeable;
    return Object.freeze({ mode, value, limit, changeable, canTruncate });
  });

  return Object.freeze({
    serverVersion,
    serverTimeZone,
    multiReplica,
    headersReadable: headers.headersReadable,
    framedResponses,
    exceptionTag: headers.exceptionTag,
    codec,
    dictionaryEncoding,
    httpCompression,
    serverQueryCache,
    nullSafeJoin: true, // Supported in ClickHouse 26.8+ (new analyzer).
    cancel,
    overflow: Object.freeze(overflow),
    settings,
  });
}

/** Build a fallback `Capabilities` object for mock transports or offline tests. */
export function defaultCapabilities(overrides: Partial<Capabilities> = {}): Capabilities {
  return Object.freeze({
    serverVersion: "26.11.0.0",
    serverTimeZone: "UTC",
    multiReplica: false,
    headersReadable: true,
    framedResponses: false,
    exceptionTag: true,
    codec: getArrowCodec() ? "arrow_uncompressed" : "row_binary",
    dictionaryEncoding: true,
    httpCompression: true,
    serverQueryCache: true,
    nullSafeJoin: true,
    cancel: "on-disconnect",
    overflow: Object.freeze(
      OVERFLOW_SPEC.map(([mode]) =>
        Object.freeze({ mode, value: "throw", limit: null, changeable: true, canTruncate: false }),
      ),
    ),
    settings: Object.freeze([]),
    ...overrides,
  });
}

/** Build `DoctorReport` with every fallback, its reason, and the ClickHouse profile statement to close it (§9.1). */
export function buildDoctorReport(capabilities: Capabilities): DoctorReport {
  const fallbacks: { readonly capability: string; readonly using: string; readonly reason: string; readonly fix?: string }[] = [];

  if (!capabilities.headersReadable) {
    fallbacks.push(Object.freeze({
      capability: "Response headers",
      using: "Structural failure detection without summary row count",
      reason: "Origin cannot read X-ClickHouse-* headers (CORS Access-Control-Expose-Headers).",
      fix: "Configure CORS Access-Control-Expose-Headers: X-ClickHouse-Summary, X-ClickHouse-Exception-Code, X-ClickHouse-Exception-Tag, X-ClickHouse-Query-Id, X-ClickHouse-Timezone",
    }));
  }
  if (!capabilities.framedResponses) {
    fallbacks.push(Object.freeze({
      capability: "Framed responses",
      using: "Tag scanning and buffered wait_end_of_query=1",
      reason: "framing_output_format is absent or not changeable by this identity.",
      fix: "ALTER SETTINGS PROFILE <profile> SETTINGS framing_output_format CHANGEABLE_IN_READONLY",
    }));
  }
  if (!capabilities.exceptionTag) {
    fallbacks.push(Object.freeze({
      capability: "Exception tag",
      using: "Structural exception block matching",
      reason: "X-ClickHouse-Exception-Tag header was not readable.",
      fix: "Expose X-ClickHouse-Exception-Tag in Access-Control-Expose-Headers",
    }));
  }
  if (capabilities.codec === "row_binary") {
    fallbacks.push(Object.freeze({
      capability: "ArrowStream codec",
      using: "RowBinaryWithNamesAndTypes (buffered)",
      reason: getArrowCodec()
        ? "Server Arrow compression setting could not be changed."
        : 'Optional "chdf/arrow" entry point is not imported.',
      fix: getArrowCodec()
        ? "ALTER SETTINGS PROFILE <profile> SETTINGS output_format_arrow_compression_method = 'none' CHANGEABLE_IN_READONLY"
        : 'import "chdf/arrow"',
    }));
  }
  if (!capabilities.dictionaryEncoding) {
    fallbacks.push(Object.freeze({
      capability: "Dictionary-encoded LowCardinality",
      using: "Plain UTF-8 strings",
      reason: "output_format_arrow_low_cardinality_as_dictionary is not changeable.",
      fix: "ALTER SETTINGS PROFILE <profile> SETTINGS output_format_arrow_low_cardinality_as_dictionary = 1 CHANGEABLE_IN_READONLY",
    }));
  }
  if (!capabilities.serverQueryCache) {
    fallbacks.push(Object.freeze({
      capability: "Server query cache",
      using: "Client cache only",
      reason: "use_query_cache is not changeable by this identity.",
      fix: "ALTER SETTINGS PROFILE <profile> SETTINGS use_query_cache CHANGEABLE_IN_READONLY",
    }));
  }
  if (capabilities.cancel !== "on-disconnect") {
    fallbacks.push(Object.freeze({
      capability: "Cancel on disconnect",
      using: capabilities.cancel === "kill-query" ? "KILL QUERY" : "Client abort only (query may still run)",
      reason: "cancel_http_readonly_queries_on_client_close is off and not changeable.",
      fix: "ALTER SETTINGS PROFILE <profile> SETTINGS cancel_http_readonly_queries_on_client_close = 1",
    }));
  }
  for (const ov of capabilities.overflow) {
    if (ov.canTruncate) {
      const settingName = OVERFLOW_SPEC.find(([m]) => m === ov.mode)?.[1] ?? `${ov.mode}_overflow_mode`;
      fallbacks.push(Object.freeze({
        capability: `Overflow mode (${ov.mode})`,
        using: `meta.complete = "unknown" (${ov.value}, limit ${ov.limit})`,
        reason: `${settingName} is "${ov.value}" with finite limit ${ov.limit} and cannot be set to "throw".`,
        fix: `ALTER SETTINGS PROFILE <profile> SETTINGS ${settingName} = 'throw'`,
      }));
    }
  }

  const lines: string[] = [
    `ClickHouse ${capabilities.serverVersion} (tz: ${capabilities.serverTimeZone})`,
    `Codec: ${capabilities.codec} | Headers: ${capabilities.headersReadable ? "readable" : "hidden"} | Framed: ${capabilities.framedResponses ? "yes" : "no"} | Cancel: ${capabilities.cancel}`,
    "",
    "Overflow modes:",
    ...capabilities.overflow.map(
      (o) => `  ${o.mode.padEnd(10)} ${o.value.padEnd(6)} limit=${o.limit ?? "none"} changeable=${o.changeable}${o.canTruncate ? " [CAN TRUNCATE]" : ""}`,
    ),
  ];
  if (fallbacks.length) {
    lines.push("", "Fallbacks:");
    for (const f of fallbacks) {
      lines.push(`  - ${f.capability}: using ${f.using} (${f.reason})`);
      if (f.fix) lines.push(`    Fix: ${f.fix}`);
    }
  } else {
    lines.push("", "Fallbacks: none (full capability profile)");
  }

  return Object.freeze({
    capabilities,
    fallbacks: Object.freeze(fallbacks),
    text: lines.join("\n"),
  });
}
