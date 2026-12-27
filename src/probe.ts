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
import { INSPECT } from "./format.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";

/** Overflow mode -> [settingName, limitSettingNames]. */
const lim = (prep: "to" | "in", k: string): readonly string[] => [`max_rows_${prep}_${k}`, `max_bytes_${prep}_${k}`];
const OVERFLOW_SPEC: readonly (readonly [OverflowMode, string, readonly string[]])[] = (
  [
    ["result", ["max_result_rows", "max_result_bytes"]],
    ["read", lim("to", "read")],
    ["read_leaf", lim("to", "read_leaf"), "read_overflow_mode_leaf"],
    ["timeout", ["max_execution_time"]],
    ["group_by", ["max_rows_to_group_by", "max_bytes_before_external_group_by"]],
    ["sort", lim("to", "sort")],
    ["join", lim("in", "join")],
    ["distinct", lim("in", "distinct")],
    ["set", lim("in", "set")],
    ["transfer", lim("to", "transfer")],
  ] as const
).map(([m, ls, s]) => [m, s ?? `${m}_overflow_mode`, ls] as const);

/** Setting name controlling each ClickHouse overflow mode (L6/overflow, §9.5). */
export const OVERFLOW_SETTING_NAME: Readonly<Record<OverflowMode, string>> = Object.freeze(
  Object.fromEntries(OVERFLOW_SPEC.map(([m, s]) => [m, s])) as Record<OverflowMode, string>,
);

const FEATURE_SETTINGS: readonly string[] = [
  "framing_output_format",
  "output_format_arrow_compression_method",
  "output_format_arrow_low_cardinality_as_dictionary",
  "output_format_json_quote_64bit_integers",
  "enable_http_compression",
  "use_query_cache",
  "cancel_http_readonly_queries_on_client_close",
  "log_comment",
  "http_wait_end_of_query",
  "wait_end_of_query",
  "join_use_nulls",
  "use_query_condition_cache",
  "use_skip_indexes_on_data_read",
  "max_threads",
  "max_memory_usage",
  "max_block_size",
  "priority",
  "readonly",
];

export const PROBED_SETTINGS: readonly string[] = [
  ...FEATURE_SETTINGS,
  ...OVERFLOW_SPEC.flatMap(([, mode, limits]) => [mode, ...limits]),
];

const SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Build the single batched probe SQL (§9.1), optionally appending extra validated
 * setting names configured on `connect({ settings })` (decision 0134).
 */
export function buildProbeSql(extraSettings?: readonly string[]): string {
  const names = new Set<string>(PROBED_SETTINGS);
  if (extraSettings) {
    for (const s of extraSettings) {
      if (SETTING_NAME_RE.test(s)) names.add(s);
    }
  }
  return (
    `SELECT version() AS server_version, timezone() AS server_timezone, ` +
    `groupArray((name, value, toUInt8(readonly))) AS settings_list ` +
    `FROM system.settings WHERE name IN (${[...names].map((s) => `'${s}'`).join(", ")}) ` +
    `FORMAT RowBinaryWithNamesAndTypes`
  );
}

/**
 * Single batched probe SQL (§9.1): version, timezone, and every probed setting with its readonly flag.
 * Queries `system.settings` at the top level (never inside a scalar subquery) because ClickHouse resets
 * `max_result_rows` and `max_result_bytes` to `0` inside scalar subqueries (E4-cloud, #264).
 */
export const PROBE_SQL = buildProbeSql();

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

export type ArrowCompressionPreference = "auto" | "zstd" | "lz4" | "none";

export interface DoctorDiagnostic {
  readonly capability: string;
  readonly using: string;
  readonly reason: string;
  readonly fix?: string;
  readonly warning: string;
}

/** Build `Capabilities` from raw probe RowBinary bytes and observed headers. */
export function buildCapabilities(
  bytes: Uint8Array,
  headers: ProbeHeaders,
  multiReplica: boolean | "unknown" = "unknown",
  arrowCompression: ArrowCompressionPreference = "none",
): Capabilities {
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

  // Select codec based on registered chdf/arrow, negotiated arrowCompression preference, and setting mutability (§9.3, decision 0174).
  let codec: Codec = "row_binary";
  const arrow = getArrowCodec();
  if (arrow) {
    const arrowComp = get("output_format_arrow_compression_method");
    if (arrowComp?.changeable) {
      if (arrowCompression === "zstd") {
        codec = arrow.supportsCompression?.("zstd")
          ? "arrow_zstd_worker"
          : arrow.supportsCompression?.("lz4")
            ? "arrow_lz4_worker"
            : "arrow_uncompressed";
      } else if (arrowCompression === "lz4") {
        codec = arrow.supportsCompression?.("lz4") ? "arrow_lz4_worker" : "arrow_uncompressed";
      } else if (arrowCompression === "auto") {
        codec = arrow.supportsCompression?.("zstd")
          ? "arrow_zstd_worker"
          : arrow.supportsCompression?.("lz4")
            ? "arrow_lz4_worker"
            : "arrow_uncompressed";
      } else {
        codec = "arrow_uncompressed";
      }
    } else if (arrowComp?.value === "none") {
      codec = "arrow_uncompressed";
    } else if (arrowComp?.value === "zstd") {
      codec = arrow.supportsCompression?.("zstd") ? "arrow_zstd_worker" : "row_binary";
    } else {
      codec = arrow.supportsCompression?.("lz4") ? "arrow_lz4_worker" : "row_binary";
    }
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
export function buildDoctorReport(capabilities: Capabilities, diagnostics: readonly DoctorDiagnostic[] = []): DoctorReport {
  const fallbacks: { readonly capability: string; readonly using: string; readonly reason: string; readonly fix?: string }[] = [];
  const add = (capability: string, using: string, reason: string, fix?: string): void => void fallbacks.push(Object.freeze({ capability, using, reason, ...(fix ? { fix } : {}) }));
  const alter = (s: string): string => `ALTER SETTINGS PROFILE <profile> SETTINGS ${s}`;

  if (!capabilities.headersReadable) add("Response headers", "Structural failure detection without summary row count", "Origin cannot read X-ClickHouse-* headers (CORS Access-Control-Expose-Headers).", "Configure CORS Access-Control-Expose-Headers: X-ClickHouse-Summary, X-ClickHouse-Exception-Code, X-ClickHouse-Exception-Tag, X-ClickHouse-Query-Id, X-ClickHouse-Timezone");
  if (!capabilities.framedResponses) add("Framed responses", "Tag scanning and buffered wait_end_of_query=1", "framing_output_format is absent or not changeable by this identity.", alter("framing_output_format CHANGEABLE_IN_READONLY"));
  if (!capabilities.exceptionTag) add("Exception tag", "Structural exception block matching", "X-ClickHouse-Exception-Tag header was not readable.", "Expose X-ClickHouse-Exception-Tag in Access-Control-Expose-Headers");
  if (capabilities.codec === "row_binary") add("ArrowStream codec", "RowBinaryWithNamesAndTypes (buffered)", getArrowCodec() ? "Server Arrow compression setting could not be changed." : 'Optional "@chdf/chdf/arrow" entry point is not imported.', getArrowCodec() ? alter("output_format_arrow_compression_method = 'none' CHANGEABLE_IN_READONLY") : 'import "@chdf/chdf/arrow"');
  if (!capabilities.dictionaryEncoding) add("Dictionary-encoded LowCardinality", "Plain UTF-8 strings", "output_format_arrow_low_cardinality_as_dictionary is not changeable.", alter("output_format_arrow_low_cardinality_as_dictionary = 1 CHANGEABLE_IN_READONLY"));
  if (!capabilities.serverQueryCache) add("Server query cache", "Client cache only", "use_query_cache is not changeable by this identity.", alter("use_query_cache CHANGEABLE_IN_READONLY"));
  if (capabilities.cancel !== "on-disconnect") add("Cancel on disconnect", capabilities.cancel === "kill-query" ? "KILL QUERY" : "Client abort only (query may still run)", "cancel_http_readonly_queries_on_client_close is off and not changeable.", alter("cancel_http_readonly_queries_on_client_close = 1"));
  for (const ov of capabilities.overflow) {
    if (ov.canTruncate) {
      const settingName = OVERFLOW_SPEC.find(([m]) => m === ov.mode)?.[1] ?? `${ov.mode}_overflow_mode`;
      add(`Overflow mode (${ov.mode})`, `meta.complete = "unknown" (${ov.value}, limit ${ov.limit})`, `${settingName} is "${ov.value}" with finite limit ${ov.limit} and cannot be set to "throw".`, alter(`${settingName} = 'throw'`));
    }
  }
  const canResultLimit = (name: string): boolean => capabilities.settings.some((s) => s.name === name && s.changeable);
  const resMode = capabilities.settings.find((s) => s.name === "result_overflow_mode");
  const resModeOk = resMode === undefined || resMode.changeable || resMode.value === "throw";
  const clientEnforcedLimits: string[] = [];
  if (!canResultLimit("max_result_rows") || !resModeOk) clientEnforcedLimits.push("max_result_rows");
  if (!canResultLimit("max_result_bytes") || !resModeOk) clientEnforcedLimits.push("max_result_bytes");
  if (clientEnforcedLimits.length) {
    const fixParts = clientEnforcedLimits.map((s) => `${s} CHANGEABLE_IN_READONLY`);
    if (!resModeOk) fixParts.push("result_overflow_mode = 'throw'");
    add(
      "Result budget",
      `client-enforced (${clientEnforcedLimits.join(", ")})`,
      `${clientEnforcedLimits.join(" and ")} ${clientEnforcedLimits.length > 1 ? "are" : "is"} not changeable by this identity.`,
      alter(fixParts.join(", ")),
    );
  }
  const warnings: string[] = [];
  for (const d of diagnostics) {
    add(d.capability, d.using, d.reason, d.fix);
    warnings.push(d.warning);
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
  if (warnings.length) {
    lines.push("", "Warnings:");
    for (const w of warnings) lines.push(`  - ${w}`);
  }

  const report: DoctorReport = {
    capabilities,
    fallbacks: Object.freeze(fallbacks),
    text: lines.join("\n"),
    ...(warnings.length ? { warnings: Object.freeze(warnings) } : {}),
  };
  Object.defineProperty(report, INSPECT, { value: () => report.text });
  return Object.freeze(report);
}
