// Build-time query sealing: compiles Frames into a verified SealManifest and server artifacts (spec §12.2).
// Runs in build tooling and `chdf seal` CLI; never imported by the compiler-free `chdf/sealed` runtime.

import type {
  BackfillPartitionSpec,
  BackfillStep,
  BackfillSynthesisOptions,
  BackfillSynthesisResult,
  Catalog,
  CatalogSnapshot,
  ChDtype,
  EndpointSpec,
  ManifestSignature,
  MvRefreshOptions,
  MvSynthesisOptions,
  MvSynthesisResult,
  SealedDirectEntry,
  SealedGovernance,
  SealedRouteEntry,
  SealedStaticEntry,
  SealedTypesOptions,
  SealedViewEntry,
  SealableQuery,
  SealManifest,
  SealManifestInput,
  SealOptions,
  SealOutput,
  SealTarget,
  SealTargetOutput,
  StaticSealBundle,
  StaticSealedDataset,
  Table,
  TableInfo,
} from "../spec/contracts.ts";
import { catalog, versionOf } from "./catalog.ts";
import { causalCheckOptions } from "./causal.ts";
import { paramName } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { isValidUtf8, parseDtype } from "./dtype.ts";
import { ChdfError, fail, notYet } from "./errors.ts";
import { approximateColumns } from "./evidence.ts";
import { isFrame, sourceColsOf } from "./frame.ts";
import {
  lineageOf,
  planDiff,
  tableDiff,
  type ColumnProvenance,
  type ColumnTypeChange,
  type LineageAggregationRef,
  type LineageFilterRef,
  type LineageInput,
  type LineageJoinRef,
  type LineageMeasureRef,
  type LineageSource,
  type PlanDiffClassification,
  type PlanDiffResult,
  type PlanLineage,
  type TableDiffConnection,
  type TableDiffOptions,
  type TableDiffResult,
  type TableDiffSample,
  type TableDiffSide,
} from "./lineage.ts";
import {
  bakedLiteralSql,
  checkMvLatencyGuard,
  inlineSqlSlots,
  planMvVde,
  synthesizeBackfill,
  synthesizeMv,
  type MvLatencyGuardLimits,
  type MvLatencyGuardResult,
  type MvLatencyGuardSample,
  type MvLatencyGuardSpec,
  type MvVdeOptions,
  type MvVdePlan,
} from "./mv.ts";
import {
  emitFelderaSql,
  planIncrementalization,
  type FelderaConnectorSpec,
  type FelderaSqlOptions,
  type FelderaSqlProgram,
  type FelderaTableDdl,
  type IncrementalizationBlocker,
  type IncrementalizationEngine,
  type IncrementalizationOptions,
  type IncrementalizationPlan,
  type IncrementalizationPreference,
  type IncrementalizationRoute,
  type InferredLateness,
  type StatefulFeature,
} from "./incremental.ts";
import { signManifest, verifyManifest } from "./sealed.ts";
import { sha256Hex } from "./sha256.ts";
import { containsExternalTable, containsStaticKeyNode, isSafeSourceNode, quote, type Compiled } from "./sql.ts";
import { takes } from "./takes.ts";

export { checkMvLatencyGuard, emitFelderaSql, lineageOf, planDiff, planIncrementalization, planMvVde, synthesizeBackfill, synthesizeMv, tableDiff };
export type {
  BackfillPartitionSpec,
  BackfillStep,
  BackfillSynthesisOptions,
  BackfillSynthesisResult,
  ColumnProvenance,
  ColumnTypeChange,
  EndpointSpec,
  FelderaConnectorSpec,
  FelderaSqlOptions,
  FelderaSqlProgram,
  FelderaTableDdl,
  IncrementalizationBlocker,
  IncrementalizationEngine,
  IncrementalizationOptions,
  IncrementalizationPlan,
  IncrementalizationPreference,
  IncrementalizationRoute,
  InferredLateness,
  LineageAggregationRef,
  LineageFilterRef,
  LineageInput,
  LineageJoinRef,
  LineageMeasureRef,
  LineageSource,
  ManifestSignature,
  MvLatencyGuardLimits,
  MvLatencyGuardResult,
  MvLatencyGuardSample,
  MvLatencyGuardSpec,
  MvRefreshOptions,
  MvSynthesisOptions,
  MvSynthesisResult,
  MvVdeOptions,
  MvVdePlan,
  PlanDiffClassification,
  PlanDiffResult,
  PlanLineage,
  SealableQuery,
  SealedStaticEntry,
  SealedTypesOptions,
  SealManifestInput,
  SealOptions,
  SealOutput,
  SealTarget,
  SealTargetOutput,
  StatefulFeature,
  StaticSealBundle,
  StaticSealedDataset,
  TableDiffConnection,
  TableDiffOptions,
  TableDiffResult,
  TableDiffSample,
  TableDiffSide,
};

type SingleSealOptions = Omit<SealOptions, "target" | "targets"> & { readonly target: SealTarget };

const TARGETS: readonly SealTarget[] = ["endpoints", "handlers", "views", "direct", "mv", "static"];
const FORMATS = new Set(["row_binary", "arrow", "negotiated"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const GUARDED_OPTIONAL_RE = /\{_chdf_set_[A-Za-z0-9_]+:UInt8\}\s*=\s*1|\(\(\{_chdf_set_[A-Za-z0-9_]+:UInt8\}\s*=\s*0\s+AND\s+\{_chdf_set_/;

const quoteIdent = (name: string): string => quote(name);

/** Walk a plan IR tree iteratively (L13) and return true if any unsafe `raw` or `rawQuery` node appears (skipping credential-safe external sources registered in `SAFE_SOURCE_NODES`; decision 0227). */
function containsRawSql(root: unknown): boolean {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "raw") return true;
    if (kind === "rawQuery" && !isSafeSourceNode(cur)) return true;
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) todo.push(v);
  }
  return false;
}

/** Inline author-baked compiler params and rewrite unresolved relative times into a single `now` param (§11.3, §12.2, ADR 0262). */
function finalizeSealedSql(compiled: Compiled, options: SealOptions): {
  readonly sql: string;
  readonly parameters: readonly {
    readonly name: string;
    readonly type: string;
    readonly required: boolean;
    readonly many?: true;
    readonly serverOnly?: true;
  }[];
} {
  const replacements = new Map<string, string>();
  for (const p of compiled.params) {
    replacements.set(`{${p.name}:${p.type}}`, bakedLiteralSql(p.type, p.value));
  }

  const parameters = compiled.unbound.map((u) => ({
    name: u.name,
    type: u.type,
    required: u.required,
    ...(u.many ? { many: true as const } : {}),
  }));

  if (compiled.relative.length > 0 && !options.now) {
    const used = new Set(parameters.map((p) => p.name));
    let nowName = "now";
    if (used.has(nowName)) {
      if (!used.has("as_of")) {
        nowName = "as_of";
      } else if (!used.has("chdf_now")) {
        nowName = "chdf_now";
      } else {
        let idx = 1;
        while (used.has(`chdf_now_${idx}`)) idx++;
        nowName = `chdf_now_${idx}`;
      }
    }
    used.add(nowName);
    let addedNow = false;
    for (const rel of compiled.relative) {
      const slot = `{${rel.name}:${rel.type}}`;
      if (rel.type.startsWith("DateTime")) {
        addedNow = true;
        const replacement =
          rel.back.ns === "0"
            ? `{${nowName}:DateTime64(9, 'UTC')}`
            : `addNanoseconds({${nowName}:DateTime64(9, 'UTC')}, CAST('-${rel.back.ns}' AS Int64))`;
        replacements.set(slot, replacement);
      } else {
        const baseName = `${nowName}_${rel.name.replace(/^_chdf_/, "")}`;
        let pName = baseName;
        if (used.has(pName)) {
          let idx = 1;
          while (used.has(`${baseName}_${idx}`)) idx++;
          pName = `${baseName}_${idx}`;
        }
        used.add(pName);
        replacements.set(slot, `{${pName}:${rel.type}}`);
        parameters.push({ name: pName, type: rel.type, required: true });
      }
    }
    if (addedNow) parameters.push({ name: nowName, type: "DateTime64(9, 'UTC')", required: true });
  }

  const sql = inlineSqlSlots(compiled.sql, replacements);
  return { sql, parameters };
}

/** Deterministic SHA-256 identity hash over what the server runs (§12.2). */
function sealedQueryHash(
  sql: string,
  parameters: readonly {
    readonly name: string;
    readonly type: string;
    readonly required: boolean;
    readonly many?: true;
    readonly serverOnly?: true;
  }[],
  settings: readonly (readonly [string, string])[],
): string {
  const payload = JSON.stringify({
    sql,
    parameters: parameters.map((p) => ({
      name: p.name,
      type: p.type,
      required: p.required,
      ...(p.many ? { many: true } : {}),
      ...(p.serverOnly ? { serverOnly: true } : {}),
    })),
    settings,
  });
  return sha256Hex(payload);
}

function escapeCdata(sql: string): string {
  return sql.replace(/]]>/g, "]]]]><![CDATA[>");
}

/**
 * Detect the search parameter name from a `distinctValues` / `valueCounts` options query IR (O-25, decision 0112).
 * Matches the `#searched()` filter shape: `str.startsWith` / `str.contains` whose needle (or `str.lower(needle)`)
 * is a `{ kind: "param", name }` node.
 */
function detectSearchParam(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const obj = node as Record<string, unknown>;
  const unwrapParam = (e: unknown): string | undefined => {
    if (!e || typeof e !== "object") return undefined;
    const o = e as Record<string, unknown>;
    if (o["kind"] === "param" && typeof o["name"] === "string") return o["name"];
    if (o["kind"] === "builtin" && o["name"] === "str.lower" && Array.isArray(o["args"]) && o["args"].length === 1) {
      return unwrapParam(o["args"][0]);
    }
    return undefined;
  };
  if (
    obj["kind"] === "builtin" &&
    (obj["name"] === "str.startsWith" || obj["name"] === "str.contains") &&
    Array.isArray(obj["args"]) &&
    obj["args"].length === 2
  ) {
    const found = unwrapParam(obj["args"][1]);
    if (found) return found;
  }
  for (const val of Object.values(obj)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        const found = detectSearchParam(item);
        if (found) return found;
      }
    } else if (val && typeof val === "object") {
      const found = detectSearchParam(val);
      if (found) return found;
    }
  }
  return undefined;
}

interface CompiledSealRecord {
  readonly alias: string;
  readonly hash: string;
  readonly planHash: string;
  readonly compilerVersion: string;
  readonly sql: string;
  readonly settings: readonly (readonly [string, string])[];
  readonly parameters: readonly {
    readonly name: string;
    readonly type: string;
    readonly required: boolean;
    readonly many?: true;
    readonly options?: string;
    readonly serverOnly?: true;
  }[];
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly cacheTtlSeconds?: number;
  readonly searchParam?: string;
  readonly approximate?: readonly string[];
  readonly governance: SealedGovernance;
  readonly mv?: MvSynthesisResult;
}

type CompileOneResult =
  | { readonly kind: "ok"; readonly record: CompiledSealRecord }
  | { readonly kind: "skipped"; readonly alias: string; readonly reason: string };

function compileOne(
  alias: string,
  rawFrame: SealableQuery,
  cat: Catalog<any, any> | undefined,
  options: SingleSealOptions,
  paramOptionHashes?: ReadonlyMap<string, string>,
  isOptionsQuery = false,
  serverParamSet?: ReadonlySet<string>,
  allowPartialMv = false,
): CompileOneResult {
  const resolved = typeof rawFrame === "function"
    ? (cat ? rawFrame(cat) : fail("E-TYPE", `Query ${JSON.stringify(alias)} is a factory function, so seal() requires { snapshot } or { catalog }.`))
    : rawFrame;
  if (!isFrame(resolved)) fail("E-TYPE", `Query ${JSON.stringify(alias)} must be a Frame.`);

  const plan = resolved.toIR();
  if (containsExternalTable(plan.root)) {
    fail("E-CAPABILITY", `Sealed query ${JSON.stringify(alias)} references an in-memory external table payload, which cannot be sealed into a static manifest. Pass data via a table or bound parameters instead.`);
  }
  if (containsStaticKeyNode(plan.root) && !options.allowUnsafeStaticKeys) {
    fail("E-IR", `Sealed query ${JSON.stringify(alias)} embeds static object-storage credentials, which seal() refuses by default. Use a ClickHouse namedCollection or host IAM role, or pass allowUnsafeStaticKeys: true for dev-only sealing.`);
  }
  if (!options.allowRaw && containsRawSql(plan.root)) {
    fail("E-IR", `Sealed query ${JSON.stringify(alias)} contains raw SQL, which seal() refuses unless allowRaw: true (§12.2).`);
  }

  const compiled = resolved.sql(options.now ? { now: options.now } : {});
  if ((options.target === "views" || options.target === "handlers") && GUARDED_OPTIONAL_RE.test(compiled.sql)) {
    notYet(`Sealing a guarded optional-parameter disjunction (${alias}) for ${options.target} (decision 0032)`);
  }

  const ledger = resolved.ledger();
  const advisories = resolved.advise();
  const { options: causalOpts, allowLookahead } = causalCheckOptions(ledger, resolved.info().fields);
  const causalCert = resolved.checkCausal(causalOpts);
  const roles = resolved.roles().roles;
  // L14: observed values are advisory only and never enter types, plans, versions, or manifests.
  const manifestAdvisories = advisories.filter((a) => !(a.code === "A-VALUE-OUTSIDE" && a.message.includes("observed value list")));
  const governance: SealedGovernance = Object.freeze({
    ledger,
    causal: Object.freeze({
      ok: causalCert.ok,
      violations: causalCert.violations,
      opaque: causalCert.opaque,
      allowLookahead,
    }),
    advisories: Object.freeze(manifestAdvisories.map((a) => Object.freeze({ code: a.code, message: a.message }))),
    roles,
  });

  if (!isOptionsQuery) {
    if (options.requireCausal && !causalCert.ok) {
      const why = causalCert.violations[0]?.reason ?? `plan contains ${causalCert.opaque.length} opaque node(s)`;
      fail("E-LAW", `Sealed query ${JSON.stringify(alias)} failed requireCausal: ${why}`);
    }
    if (options.noAssumptions) {
      const bad = ledger.entries.filter((e) => e.verdict === "assumed" || e.verdict === "opaque");
      if (bad.length > 0) {
        fail("E-LAW", `Sealed query ${JSON.stringify(alias)} failed noAssumptions (${bad.length} assumed/opaque ledger entry(ies)): ${bad[0]!.what}`);
      }
    }
    if (options.failOnAdvisory && advisories.length > 0) {
      fail("E-LAW", `Sealed query ${JSON.stringify(alias)} failed failOnAdvisory (${advisories.length} advisory(ies): ${advisories.map((a) => a.code).join(", ")}).`);
    }
  }

  const columns = resolved.cols.map((c) => Object.freeze({
    name: c.name,
    type: c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text,
  }));
  const approximate = approximateColumns(resolved.node, resolved.cols, sourceColsOf(resolved));

  const cacheTtlSeconds = plan.quantize?.ns
    ? Math.max(1, Number(BigInt(plan.quantize.ns) / 1_000_000_000n))
    : undefined;

  if (options.target === "mv") {
    let mv: MvSynthesisResult;
    try {
      mv = synthesizeMv(resolved, {
        ...(options.mvDatabase !== undefined ? { database: options.mvDatabase } : {}),
        ...(cat ? { catalog: cat } : {}),
      });
    } catch (err) {
      if (allowPartialMv && err instanceof ChdfError && err.code === "E-CAPABILITY") {
        return { kind: "skipped", alias, reason: err.message };
      }
      throw err;
    }
    const mvSettings: readonly (readonly [string, string])[] = Object.freeze([]);
    const mvParams: readonly { readonly name: string; readonly type: string; readonly required: boolean }[] = Object.freeze([]);
    const hash = sealedQueryHash(mv.rollupReadSql, mvParams, mvSettings);
    return {
      kind: "ok",
      record: {
        alias,
        hash,
        planHash: mv.planHash,
        compilerVersion: compiled.compilerVersion,
        sql: mv.rollupReadSql,
        settings: mvSettings,
        parameters: mvParams,
        columns: Object.freeze(columns),
        ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
        ...(approximate.length > 0 ? { approximate } : {}),
        governance,
        mv,
      },
    };
  }

  const { sql, parameters: rawParams } = finalizeSealedSql(compiled, options);
  const baseParams = rawParams.map((p) =>
    serverParamSet?.has(p.name) ? { ...p, serverOnly: true as const } : p,
  );
  const hash = sealedQueryHash(sql, baseParams, compiled.settings);

  const parameters = baseParams.map((p) => {
    const optHash = paramOptionHashes?.get(p.name);
    return Object.freeze({ ...p, ...(optHash ? { options: optHash } : {}) });
  });

  const detectedSearch = isOptionsQuery ? detectSearchParam(plan.root) : undefined;
  const searchParam =
    detectedSearch && baseParams.some((p) => p.name === detectedSearch && !p.serverOnly) ? detectedSearch : undefined;

  return {
    kind: "ok",
    record: {
      alias,
      hash,
      planHash: compiled.planHash,
      compilerVersion: compiled.compilerVersion,
      sql,
      settings: compiled.settings,
      parameters: Object.freeze(parameters),
      columns: Object.freeze(columns),
      ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
      ...(searchParam !== undefined ? { searchParam } : {}),
      ...(approximate.length > 0 ? { approximate } : {}),
      governance,
    },
  };
}

function renderMvArtifacts(
  records: readonly CompiledSealRecord[],
  options: SealOptions,
): Readonly<Record<string, string>> {
  const mvs = records.map((r) => ({ alias: r.alias, mv: r.mv! }));
  const uniqueDbs = [...new Set(mvs.map((x) => x.mv.target.database))];
  const dbStatements = uniqueDbs.map((db) => `CREATE DATABASE IF NOT EXISTS ${quoteIdent(db)};`).join("\n");

  const mvSql = [
    "-- Generated by chdf seal --target mv (spec §12.5, ADR 0143).",
    "-- Administrator-applied offline DDL; chdf never executes DDL at runtime (SECURITY.md).",
    dbStatements,
    "",
    ...mvs.map(({ alias, mv }) => `-- alias: ${alias}\n${mv.ddl}`),
  ].join("\n");

  const mvReadsSql = [
    "-- Generated by chdf seal --target mv (spec §12.5, ADR 0143).",
    "-- L9-normalized rollup read queries targeting the synthesized AggregatingMergeTree tables.",
    "",
    ...mvs.map(({ alias, mv }) => [
      `-- alias: ${alias} | planHash: ${mv.planHash} | target: ${mv.target.database}.${mv.target.table}`,
      `${mv.rollupReadSql};`,
    ].join("\n")),
    "",
  ].join("\n\n");

  const tables: readonly TableInfo[] = Object.freeze(mvs.map((x) => x.mv.tableSpec));
  const snapshot: CatalogSnapshot = {
    snapshotVersion: "0.5",
    serverVersion: "chdf-mv-synthesis",
    pulledAt: options.now ?? "1970-01-01T00:00:00Z",
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  };
  const mvCatalogJson = `${JSON.stringify(snapshot, null, 2)}\n`;

  return Object.freeze({
    "mv.sql": mvSql,
    "mv-reads.sql": mvReadsSql,
    "mv-catalog.json": mvCatalogJson,
  });
}

function buildEndpointSpecs(records: readonly CompiledSealRecord[], options: SingleSealOptions): readonly EndpointSpec[] {
  const artifactFormat = options.format === "arrow" ? "ArrowStream" : "RowBinaryWithNamesAndTypes";
  return Object.freeze(
    records.map((r) =>
      Object.freeze({
        hash: r.hash,
        alias: r.alias,
        route: `/q/${r.hash}`,
        format: artifactFormat,
        sql: r.sql,
        parameters: r.parameters,
        settings: r.settings,
        ...(r.cacheTtlSeconds !== undefined ? { cacheTtlSeconds: r.cacheTtlSeconds } : {}),
      }) as EndpointSpec,
    ),
  );
}

function renderServerArtifact(
  records: readonly CompiledSealRecord[],
  options: SingleSealOptions,
  endpoints?: readonly EndpointSpec[],
): string {
  const target = options.target;
  const artifactFormat = options.format === "arrow" ? "ArrowStream" : "RowBinaryWithNamesAndTypes";
  if (target === "handlers") {
    const rules = records.map((r) => {
      const cleanSql = r.sql.replace(/\s+FORMAT\s+[A-Za-z0-9_]+\s*;?\s*$/i, "").replace(/;\s*$/, "");
      if (options.format === "negotiated") {
        return [
          "    <rule>",
          `      <url>/q/${r.hash}</url>`,
          "      <methods>POST</methods>",
          "      <headers>",
          "        <Accept>regex:(?i).*application/vnd\\.apache\\.arrow\\.stream.*</Accept>",
          "      </headers>",
          "      <handler>",
          "        <type>predefined_query_handler</type>",
          `        <query><![CDATA[${escapeCdata(cleanSql)}\nFORMAT ArrowStream]]></query>`,
          "      </handler>",
          "    </rule>",
          "    <rule>",
          `      <url>/q/${r.hash}</url>`,
          "      <methods>POST</methods>",
          "      <handler>",
          "        <type>predefined_query_handler</type>",
          `        <query><![CDATA[${escapeCdata(cleanSql)}\nFORMAT RowBinaryWithNamesAndTypes]]></query>`,
          "      </handler>",
          "    </rule>",
        ].join("\n");
      }
      return [
        "    <rule>",
        `      <url>/q/${r.hash}</url>`,
        "      <methods>POST</methods>",
        "      <handler>",
        "        <type>predefined_query_handler</type>",
        `        <query><![CDATA[${escapeCdata(cleanSql)}\nFORMAT ${artifactFormat}]]></query>`,
        "      </handler>",
        "    </rule>",
      ].join("\n");
    }).join("\n");
    return [
      "<!--",
      "  Generated by chdf seal --target handlers (spec §12.2).",
      "  WARNING: Removing ClickHouse's default dynamic_query_handler applies port-wide to this listener.",
      "  Keep administrative/internal access on a separate port or interface.",
      "-->",
      "<clickhouse>",
      "  <http_handlers>",
      rules,
      "  </http_handlers>",
      "</clickhouse>",
      "",
    ].join("\n");
  }

  if (target === "views") {
    const db = options.viewDatabase ?? "chdf_views";
    const reader = options.readerRole ?? "chdf_reader";
    const definerClause = options.viewDefiner ? `DEFINER = ${quoteIdent(options.viewDefiner)} ` : "";
    const statements = records.map((r) => [
      `-- alias: ${r.alias} | planHash: ${r.planHash}`,
      `CREATE OR REPLACE VIEW ${quoteIdent(db)}.${quoteIdent(`q_${r.hash}`)} ${definerClause}SQL SECURITY DEFINER AS`,
      `${r.sql.replace(/;\s*$/, "")};`,
      `GRANT SELECT ON ${quoteIdent(db)}.${quoteIdent(`q_${r.hash}`)} TO ${quoteIdent(reader)};`,
    ].join("\n")).join("\n\n");
    return [
      "-- Generated by chdf seal --target views (spec §12.2).",
      "-- Note: parameterized views lock SCOPE only; readers can still compose SQL over granted views.",
      "-- Pair the reader role with a restrictive settings profile and quota:",
      `--   CREATE SETTINGS PROFILE IF NOT EXISTS chdf_sealed_readonly SETTINGS readonly = 1, max_rows_to_read = 10000000, read_overflow_mode = 'throw', result_overflow_mode = 'throw', max_execution_time = 30, timeout_overflow_mode = 'throw';`,
      `CREATE DATABASE IF NOT EXISTS ${quoteIdent(db)};`,
      "",
      statements,
      "",
    ].join("\n");
  }

  if (target === "endpoints") {
    return `${JSON.stringify(endpoints ?? buildEndpointSpecs(records, options), null, 2)}\n`;
  }

  return [
    "-- Generated by chdf seal --target direct (spec §12.2).",
    "-- Note: `direct` locks neither query shape nor scope; intended for development and intranet deployments.",
    "-- Verify changeable_in_readonly settings are permitted on the target profile:",
    "--   SELECT name, value, readonly FROM system.settings WHERE name IN ('framing_output_format', 'output_format_arrow_compression_method', 'enable_http_compression', 'use_query_cache', 'log_comment');",
    "CREATE SETTINGS PROFILE IF NOT EXISTS chdf_direct_readonly SETTINGS",
    "  readonly = 1,",
    "  max_rows_to_read = 10000000,",
    "  read_overflow_mode = 'throw',",
    "  result_overflow_mode = 'throw',",
    "  max_execution_time = 30,",
    "  timeout_overflow_mode = 'throw';",
    "",
  ].join("\n");
}

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < n ? bytes[i + 1]! : 0;
    const b2 = i + 2 < n ? bytes[i + 2]! : 0;
    out += B64_ALPHA[b0 >>> 2]!;
    out += B64_ALPHA[((b0 & 3) << 4) | (b1 >>> 4)]!;
    out += i + 1 < n ? B64_ALPHA[((b1 & 15) << 2) | (b2 >>> 6)]! : "=";
    out += i + 2 < n ? B64_ALPHA[b2 & 63]! : "=";
  }
  return out;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function canonicalStaticJson(value: unknown, depth = 0): string {
  if (depth > 64) fail("E-MANIFEST", "Static bundle payload exceeds maximum nesting depth.");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-MANIFEST", "Static bundle payload contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((el) => canonicalStaticJson(el, depth + 1)).join(",")}]`;
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-MANIFEST", `Forbidden key ${JSON.stringify(k)} in static bundle payload.`);
      const v = value[k];
      if (v !== undefined) parts.push(`${JSON.stringify(k)}:${canonicalStaticJson(v, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  fail("E-MANIFEST", "Static bundle payload contains an unsupported non-JSON value.");
}

function serializeStaticDatasets(
  records: readonly CompiledSealRecord[],
  options: SingleSealOptions,
): {
  readonly datasets: Readonly<Record<string, StaticSealedDataset>>;
  readonly rowCounts: ReadonlyMap<string, number>;
  readonly formats: ReadonlyMap<string, "json" | "arrow">;
  readonly contentHashes: ReadonlyMap<string, string>;
  readonly artifacts: Record<string, string>;
} {
  const defaultFormat: "json" | "arrow" = options.staticFormat ?? "json";
  if (defaultFormat !== "json" && defaultFormat !== "arrow") {
    fail("E-TYPE", `seal({ staticFormat }) must be "json" or "arrow", got ${JSON.stringify(options.staticFormat)}.`);
  }
  const rawMap = options.staticData;
  if (rawMap !== undefined && !isPlainRecord(rawMap)) {
    fail("E-TYPE", "seal({ staticData }) must be a plain object keyed by query alias.");
  }
  const datasets: Record<string, StaticSealedDataset> = {};
  const rowCounts = new Map<string, number>();
  const formats = new Map<string, "json" | "arrow">();
  const contentHashes = new Map<string, string>();
  const artifacts: Record<string, string> = {};
  const hashDataset = (ds: StaticSealedDataset): string =>
    sha256Hex(`chdf-static-dataset-v1\n${canonicalStaticJson(ds)}`);

  for (const r of records) {
    const raw = rawMap && Object.prototype.hasOwnProperty.call(rawMap, r.alias) ? rawMap[r.alias] : undefined;
    if (raw === undefined) {
      formats.set(r.hash, defaultFormat);
      continue;
    }
    if (raw instanceof Uint8Array) {
      const b64 = encodeBase64(raw);
      const ds: StaticSealedDataset = Object.freeze({ format: "arrow" as const, encoding: "base64" as const, data: b64 });
      datasets[r.hash] = ds;
      formats.set(r.hash, "arrow");
      contentHashes.set(r.hash, hashDataset(ds));
      artifacts[`data/${r.hash}.arrow.b64`] = b64;
      continue;
    }
    const isTableLike = !Array.isArray(raw) && raw !== null && typeof raw === "object" && typeof (raw as Table).toSerializableRows === "function";
    if (defaultFormat === "arrow" && isTableLike) {
      const arrow = getArrowCodec();
      if (!arrow) {
        fail("E-CAPABILITY", 'seal({ staticFormat: "arrow" }) with a Table requires @chdf/chdf/arrow to be imported.');
      }
      const bytes = arrow.encode(raw as Table);
      const b64 = encodeBase64(bytes);
      const ds: StaticSealedDataset = Object.freeze({ format: "arrow" as const, encoding: "base64" as const, data: b64 });
      datasets[r.hash] = ds;
      rowCounts.set(r.hash, (raw as Table).numRows);
      formats.set(r.hash, "arrow");
      contentHashes.set(r.hash, hashDataset(ds));
      artifacts[`data/${r.hash}.arrow.b64`] = b64;
      continue;
    }
    let rows: readonly Readonly<Record<string, unknown>>[];
    if (isTableLike) {
      const tbl = raw as Table;
      const baseRows = tbl.toSerializableRows({ bigintAsString: "always" }) as readonly Readonly<Record<string, unknown>>[];
      const overridesByRow = new Map<number, Record<string, unknown>>();
      if (Array.isArray(tbl.columns) && typeof tbl.col === "function") {
        for (const colInfo of tbl.columns) {
          let curD: ChDtype = colInfo.dtype;
          while (curD.kind === "nullable" || curD.kind === "lowCardinality" || curD.kind === "simpleAggregateFunction") {
            curD = curD.inner;
          }
          if (curD.kind !== "string") continue;
          const col = tbl.col(colInfo.name as never);
          if (typeof col?.getBytes !== "function") continue;
          for (let ri = 0; ri < baseRows.length; ri++) {
            const b = col.getBytes(ri);
            if (b !== null && b.byteLength > 0 && !isValidUtf8(b)) {
              let patch = overridesByRow.get(ri);
              if (!patch) {
                patch = { ...baseRows[ri]! };
                overridesByRow.set(ri, patch);
              }
              patch[colInfo.name] = Object.freeze({ $chdf: "bytes" as const, base64: encodeBase64(b) });
            }
          }
        }
      }
      rows =
        overridesByRow.size === 0
          ? baseRows
          : baseRows.map((baseRow, ri) => {
              const patch = overridesByRow.get(ri);
              return patch ? Object.freeze(patch) : baseRow;
            });
    } else if (Array.isArray(raw)) {
      const normalizeStaticVal = (val: unknown): unknown => {
        if (typeof val === "bigint") return val.toString();
        if (val instanceof Uint8Array) return Object.freeze({ $chdf: "bytes" as const, base64: encodeBase64(val) });
        if (Array.isArray(val)) return Object.freeze(val.map(normalizeStaticVal));
        if (val instanceof Map) {
          const out: Record<string, unknown> = {};
          for (const [k, v] of val.entries()) out[String(k)] = normalizeStaticVal(v);
          return Object.freeze(out);
        }
        if (val !== null && typeof val === "object") {
          if (typeof (val as { toJSON?: unknown }).toJSON === "function") {
            return normalizeStaticVal((val as { toJSON(): unknown }).toJSON());
          }
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            if (v !== undefined) out[k] = normalizeStaticVal(v);
          }
          return Object.freeze(out);
        }
        return val;
      };
      rows = raw.map((item) => {
        if (!isPlainRecord(item)) fail("E-TYPE", `staticData[${JSON.stringify(r.alias)}] rows must be plain objects.`);
        return normalizeStaticVal(item) as Readonly<Record<string, unknown>>;
      });
    } else {
      fail("E-TYPE", `staticData[${JSON.stringify(r.alias)}] must be a row array, Table, or Arrow Uint8Array.`);
    }
    const frozenRows = Object.freeze(rows);
    const ds: StaticSealedDataset = Object.freeze({ format: "json" as const, rows: frozenRows });
    datasets[r.hash] = ds;
    rowCounts.set(r.hash, frozenRows.length);
    formats.set(r.hash, "json");
    contentHashes.set(r.hash, hashDataset(ds));
    artifacts[`data/${r.hash}.json`] = `${JSON.stringify(frozenRows, null, 2)}\n`;
  }
  return { datasets: Object.freeze(datasets), rowCounts, formats, contentHashes, artifacts };
}

const DEFAULT_ARTIFACT_FILES: Readonly<Record<Exclude<SealTarget, "mv">, string>> = {
  endpoints: "endpoints.json",
  handlers: "handlers.xml",
  views: "views.sql",
  direct: "direct.sql",
  static: "static-bundle.json",
};

function resolveServerParams(raw: unknown): ReadonlySet<string> {
  if (raw === undefined) return new Set();
  if (!Array.isArray(raw)) fail("E-TYPE", "seal({ serverParams }) must be an array of parameter names.");
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || FORBIDDEN_KEYS.has(item)) {
      fail("E-TYPE", `Invalid parameter name ${JSON.stringify(item)} in seal({ serverParams }).`);
    }
    out.add(paramName(item));
  }
  return out;
}

function sealSingleTarget(
  queries: Readonly<Record<string, SealableQuery>>,
  options: SingleSealOptions,
  allowPartialMv = false,
): SealTargetOutput {
  if (options.stripGovernance !== undefined && typeof options.stripGovernance !== "boolean") {
    fail("E-TYPE", "seal() stripGovernance must be a boolean.");
  }
  if (options.signKeyId !== undefined && options.signKey === undefined) {
    fail("E-TYPE", "seal() signKeyId requires signKey.");
  }

  const serverParamSet = resolveServerParams(options.serverParams);
  if (serverParamSet.size > 0 && options.target !== "endpoints") {
    fail(
      "E-CAPABILITY",
      `seal({ serverParams }) is only supported on the "endpoints" target (createSealedHandler({ authorize })), not ${JSON.stringify(options.target)}.`,
    );
  }

  const cat: Catalog<any, any> | undefined = options.catalog ?? (options.snapshot ? (catalog(options.snapshot) as Catalog<any, any>) : undefined);
  const warnings: string[] = [];

  if (options.target === "direct" && options.publicOrigin) {
    warnings.push("Target `direct` locks neither query shape nor scope and is unsafe on a public browser origin (§12.2); use `handlers` or `endpoints`.");
  }

  const recordsByHash = new Map<string, number>();
  const userHashes = new Map<string, string>();
  const orderedRecords: CompiledSealRecord[] = [];
  const skipped: { readonly alias: string; readonly reason: string }[] = [];
  const register = (rec: CompiledSealRecord, isUserQuery: boolean): void => {
    const existingIdx = recordsByHash.get(rec.hash);
    if (existingIdx === undefined) {
      recordsByHash.set(rec.hash, orderedRecords.length);
      orderedRecords.push(rec);
      if (isUserQuery) userHashes.set(rec.hash, rec.alias);
      return;
    }
    if (!isUserQuery) return;
    const prevUser = userHashes.get(rec.hash);
    if (prevUser !== undefined) {
      fail("E-IR", `Sealed queries ${JSON.stringify(prevUser)} and ${JSON.stringify(rec.alias)} compile to identical hash ${rec.hash}; export a single alias.`);
    }
    // User query matches an option-only query: keep its hash and promote the user alias/metadata.
    const prevOpt = orderedRecords[existingIdx]!;
    orderedRecords[existingIdx] = prevOpt.searchParam && !rec.searchParam
      ? { ...rec, searchParam: prevOpt.searchParam }
      : rec;
    userHashes.set(rec.hash, rec.alias);
  };

  // Seal parameter options queries first so parent queries can reference their hashes (§12.2).
  const optionHashesByQuery = new Map<string, Map<string, string>>();
  if (options.parameterOptions) {
    if (options.target === "mv") {
      fail("E-CAPABILITY", 'seal({ target: "mv" }) does not support parameterOptions (ClickHouse materialized views cannot contain query parameters).');
    }
    for (const [qAlias, paramMap] of Object.entries(options.parameterOptions)) {
      if (FORBIDDEN_KEYS.has(qAlias)) fail("E-IR", `Forbidden key ${JSON.stringify(qAlias)} in parameterOptions.`);
      if (!(qAlias in queries)) fail("E-NAME", `parameterOptions names unknown query ${JSON.stringify(qAlias)}.`);
      const map = new Map<string, string>();
      for (const [pName, optFrame] of Object.entries(paramMap)) {
        if (FORBIDDEN_KEYS.has(pName)) fail("E-IR", `Forbidden parameter key ${JSON.stringify(pName)} in parameterOptions.`);
        if (serverParamSet.has(pName)) {
          fail("E-TYPE", `Parameter ${JSON.stringify(pName)} on ${JSON.stringify(qAlias)} cannot be in both serverParams and parameterOptions.`);
        }
        const optAlias = `${qAlias}__options__${pName}`;
        const optRes = compileOne(optAlias, optFrame, cat, options, undefined, true, serverParamSet, false);
        if (optRes.kind !== "ok") continue;
        const optRec = optRes.record;
        if ((options.target === "endpoints" || options.target === "handlers") && !options.acknowledgeCountDisclosure) {
          if (optRec.columns.some((c) => c.name === "count")) {
            warnings.push(
              `Options query for ${qAlias}.${pName} exposes a \`count\` column on public target ${options.target} (§12.2): prefer distinctValues() to avoid disclosing volume distributions.`,
            );
          }
        }
        register(optRec, false);
        map.set(pName, optRec.hash);
      }
      optionHashesByQuery.set(qAlias, map);
    }
  }

  const queryNames = Object.keys(queries).sort();
  if (!queryNames.length) fail("E-TYPE", "seal() requires at least one query.");
  for (const alias of queryNames) {
    if (FORBIDDEN_KEYS.has(alias)) fail("E-IR", `Forbidden query alias ${JSON.stringify(alias)}.`);
    const res = compileOne(alias, queries[alias]!, cat, options, optionHashesByQuery.get(alias), false, serverParamSet, allowPartialMv);
    if (res.kind === "skipped") {
      skipped.push(Object.freeze({ alias: res.alias, reason: res.reason }));
      warnings.push(`Skipped MV synthesis for ${JSON.stringify(res.alias)}: ${res.reason}`);
      continue;
    }
    register(res.record, true);
  }

  if (options.target === "mv" && orderedRecords.length === 0) {
    const names = skipped.map((s) => s.alias).join(", ");
    fail(
      "E-CAPABILITY",
      `seal() target "mv" found no MV-eligible queries (skipped ${skipped.length}: ${names}). First reason: ${skipped[0]?.reason ?? "unknown"}`,
    );
  }

  if (serverParamSet.size > 0) {
    const matched = new Set<string>();
    for (const r of orderedRecords) {
      for (const p of r.parameters) {
        if (p.serverOnly) matched.add(p.name);
      }
    }
    for (const name of serverParamSet) {
      if (!matched.has(name)) {
        fail("E-PARAM", `seal({ serverParams }) names unknown parameter ${JSON.stringify(name)} not declared by any sealed query.`);
      }
    }
  }

  const stripGov = options.stripGovernance === true;
  const viewDb = options.viewDatabase ?? "chdf_views";
  const hasApprox = orderedRecords.some((r) => (r.approximate?.length ?? 0) > 0);
  const staticPayload = options.target === "static" ? serializeStaticDatasets(orderedRecords, options) : undefined;
  const manifestEntries = orderedRecords.map((r) => {
    const base = {
      hash: r.hash,
      planHash: r.planHash,
      alias: r.alias,
      compilerVersion: r.compilerVersion,
      parameters: r.parameters,
      columns: r.columns,
      ...(r.cacheTtlSeconds !== undefined ? { cacheTtlSeconds: r.cacheTtlSeconds } : {}),
      ...(r.searchParam !== undefined ? { searchParam: r.searchParam } : {}),
      ...(r.approximate?.length ? { approximate: r.approximate } : {}),
      ...(!stripGov ? { governance: r.governance } : {}),
    };
    if (options.target === "endpoints" || options.target === "handlers") {
      return { ...base, route: `/q/${r.hash}` } as SealedRouteEntry;
    }
    if (options.target === "views") {
      return { ...base, view: { database: viewDb, name: `q_${r.hash}` } } as SealedViewEntry;
    }
    if (options.target === "static") {
      const fmt = staticPayload!.formats.get(r.hash) ?? "json";
      const rc = staticPayload!.rowCounts.get(r.hash);
      const contentHash = staticPayload!.contentHashes.get(r.hash);
      const ext = fmt === "arrow" ? "arrow" : "json";
      return {
        ...base,
        artifact: `data/${r.hash}.${ext}`,
        format: fmt,
        ...(rc !== undefined ? { rowCount: rc } : {}),
        ...(contentHash !== undefined ? { contentHash } : {}),
      } as SealedStaticEntry;
    }
    return { ...base, sql: r.sql, settings: r.settings } as SealedDirectEntry;
  });

  const manifest = verifyManifest({
    sealVersion: hasApprox ? "1.1" : "1.0",
    target: options.target === "mv" ? "direct" : options.target,
    queries: manifestEntries,
  });

  const signature =
    options.signKey !== undefined
      ? signManifest(manifest, {
          key: options.signKey,
          ...(options.signKeyId !== undefined ? { keyId: options.signKeyId } : {}),
        })
      : undefined;

  let staticBundle: StaticSealBundle | undefined;
  let artifacts = options.target === "mv" ? renderMvArtifacts(orderedRecords, options) : undefined;
  if (options.target === "static" && staticPayload) {
    const bundleHash = sha256Hex(
      `chdf-static-bundle-v1\n${canonicalStaticJson({ manifest, datasets: staticPayload.datasets })}`,
    );
    staticBundle = Object.freeze({
      bundleVersion: "1.0" as const,
      manifest: manifest as Extract<SealManifest, { readonly target: "static" }>,
      datasets: staticPayload.datasets,
      bundleHash,
      ...(signature !== undefined ? { signature } : {}),
      ...(options.now !== undefined ? { generatedAt: options.now } : {}),
    });
    const bundleJson = `${JSON.stringify(staticBundle, null, 2)}\n`;
    artifacts = Object.freeze({
      "static-bundle.json": bundleJson,
      ...staticPayload.artifacts,
    });
  }

  const endpoints = options.target === "endpoints" ? buildEndpointSpecs(orderedRecords, options) : undefined;
  const serverArtifact =
    options.target === "static"
      ? artifacts!["static-bundle.json"]!
      : artifacts
        ? artifacts["mv.sql"]!
        : renderServerArtifact(orderedRecords, options, endpoints);
  const endpointsSignature =
    endpoints !== undefined && options.signKey !== undefined
      ? signManifest(endpoints, {
          key: options.signKey,
          ...(options.signKeyId !== undefined ? { keyId: options.signKeyId } : {}),
        })
      : undefined;
  let governance: Readonly<Record<string, SealedGovernance>> | undefined;
  if (stripGov) {
    const map: Record<string, SealedGovernance> = Object.create(null) as Record<string, SealedGovernance>;
    for (const r of orderedRecords) map[r.alias] = r.governance;
    governance = Object.freeze(map);
  }
  return Object.freeze({
    manifest,
    serverArtifact,
    warnings: Object.freeze(warnings),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(endpoints !== undefined ? { endpoints } : {}),
    ...(governance !== undefined ? { governance } : {}),
    ...(signature !== undefined ? { signature } : {}),
    ...(endpointsSignature !== undefined ? { endpointsSignature } : {}),
    ...(staticBundle !== undefined ? { staticBundle } : {}),
    ...(skipped.length > 0 ? { skipped: Object.freeze(skipped) } : {}),
  });
}

function resolveSealTargets(options: SealOptions): { readonly targets: readonly SealTarget[]; readonly multiRequested: boolean } {
  if (!options) fail("E-TYPE", `seal() requires target: ${TARGETS.join(" | ")}.`);
  const multiRequested = Array.isArray(options.target) || options.targets !== undefined;
  if (options.target !== undefined && !Array.isArray(options.target) && (typeof options.target !== "string" || !TARGETS.includes(options.target))) {
    fail("E-TYPE", `seal() requires target: ${TARGETS.join(" | ")}.`);
  }
  if (options.targets !== undefined && !Array.isArray(options.targets)) {
    fail("E-TYPE", `seal({ targets }) must be an array of: ${TARGETS.join(" | ")}.`);
  }
  const rawList: unknown[] = [
    ...(Array.isArray(options.target) ? options.target : options.target !== undefined ? [options.target] : []),
    ...(options.targets ?? []),
  ];
  if (rawList.length === 0) {
    fail("E-TYPE", `seal() requires target: ${TARGETS.join(" | ")}.`);
  }
  const deduped: SealTarget[] = [];
  const seen = new Set<SealTarget>();
  for (const item of rawList) {
    if (typeof item !== "string" || !TARGETS.includes(item as SealTarget)) {
      fail("E-TYPE", `Unknown seal target ${JSON.stringify(item)}; expected one of ${TARGETS.join(" | ")}.`);
    }
    const t = item as SealTarget;
    if (!seen.has(t)) {
      seen.add(t);
      deduped.push(t);
    }
  }
  return { targets: deduped, multiRequested };
}

/** Seal exported frames into a verified `SealManifest`, target server artifact(s), and security warnings (§12.2). */
export const seal: (queries: Readonly<Record<string, SealableQuery>>, options: SealOptions) => SealOutput = /* @__PURE__ */ takes(
  "seal",
  "2 target targets snapshot catalog parameterOptions serverParams viewDatabase viewDefiner readerRole allowRaw allowUnsafeStaticKeys now publicOrigin acknowledgeCountDisclosure requireCausal noAssumptions failOnAdvisory format stripGovernance signKey signKeyId mvDatabase staticData staticFormat",
  (queries: Readonly<Record<string, SealableQuery>>, options: SealOptions): SealOutput => {
    const { targets, multiRequested } = resolveSealTargets(options);
    if (options.format !== undefined && !FORMATS.has(options.format)) {
      fail("E-TYPE", `seal() format must be "row_binary", "arrow", or "negotiated", got ${JSON.stringify(options.format)}.`);
    }
    if (!queries || typeof queries !== "object" || Array.isArray(queries)) {
      fail("E-TYPE", "seal() takes a record of named frames or factory functions.");
    }

    if (targets.length === 1 && !multiRequested) {
      return sealSingleTarget(queries, { ...options, target: targets[0]! });
    }

    const outputsMap = Object.create(null) as Partial<Record<SealTarget, SealTargetOutput>>;
    const allWarnings: string[] = [];
    const seenWarnings = new Set<string>();
    const mergedArtifacts = Object.create(null) as Record<string, string>;

    for (const t of targets) {
      // When compiling `mv` alongside query targets, ignore parameterOptions/serverParams and skip MV-ineligible exports non-fatally (decision 0227).
      const isPartialMv = t === "mv" && targets.length > 1;
      const singleOpts: SingleSealOptions = isPartialMv
        ? { ...options, target: t, parameterOptions: undefined, serverParams: undefined }
        : { ...options, target: t };
      const out = sealSingleTarget(queries, singleOpts, isPartialMv);
      outputsMap[t] = out;
      for (const w of out.warnings) {
        if (!seenWarnings.has(w)) {
          seenWarnings.add(w);
          allWarnings.push(w);
        }
      }
      const targetFiles: Readonly<Record<string, string>> =
        out.artifacts ?? { [DEFAULT_ARTIFACT_FILES[t as Exclude<SealTarget, "mv">]]: out.serverArtifact };
      for (const [fileName, content] of Object.entries(targetFiles)) {
        if (fileName in mergedArtifacts && mergedArtifacts[fileName] !== content) {
          fail("E-IR", `Multi-target seal() artifact collision on ${JSON.stringify(fileName)}.`);
        }
        mergedArtifacts[fileName] = content;
      }
    }

    // Preserve primary non-`mv` query manifest at top level so `mv` never clobbers parameterized query routes/views.
    const primaryTarget = targets.find((t) => t !== "mv") ?? targets[0]!;
    const primary = outputsMap[primaryTarget]!;
    const endpoints = outputsMap.endpoints?.endpoints;
    const endpointsSignature = outputsMap.endpoints?.endpointsSignature;

    return Object.freeze({
      manifest: primary.manifest,
      serverArtifact: primary.serverArtifact,
      warnings: Object.freeze(allWarnings),
      artifacts: Object.freeze(mergedArtifacts),
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(primary.governance !== undefined ? { governance: primary.governance } : {}),
      ...(primary.signature !== undefined ? { signature: primary.signature } : {}),
      ...(endpointsSignature !== undefined ? { endpointsSignature } : {}),
      outputs: Object.freeze(outputsMap),
    });
  },
);

/** Return sorted hashes present in `deployedHashes` that no manifest references (`chdf seal --prune`, §12.2). */
export const pruneHashes: (manifests: readonly SealManifestInput[], deployedHashes: readonly string[]) => readonly string[] = /* @__PURE__ */ takes(
  "pruneHashes",
  2,
  (manifests: readonly SealManifestInput[], deployedHashes: readonly string[]): readonly string[] => {
    if (!Array.isArray(manifests)) {
      fail("E-TYPE", "pruneHashes() expects manifests to be an array of SealManifest objects.");
    }
    if (!Array.isArray(deployedHashes)) {
      fail("E-TYPE", "pruneHashes() expects deployedHashes to be an array of hash strings.");
    }
    const active = new Set<string>();
    for (const m of manifests) {
      const verified = verifyManifest(m);
      for (const q of verified.queries) active.add(q.hash);
    }
    const dead = new Set<string>();
    for (let i = 0; i < deployedHashes.length; i++) {
      const h = deployedHashes[i];
      if (typeof h !== "string") {
        fail("E-TYPE", `pruneHashes() deployedHashes[${i}] must be a string, got ${typeof h}.`);
      }
      if (!active.has(h)) dead.add(h);
    }
    return Object.freeze([...dead].sort());
  },
);

const SEAL_TYPE_PROP = (name: string): string =>
  name !== "__proto__" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

const SEAL_TYPE_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_TS_WORDS = new Set([
  "__proto__", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
  "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this",
  "throw", "true", "try", "typeof", "var", "void", "while", "with", "as", "implements",
  "interface", "let", "package", "private", "protected", "public", "static", "yield", "any",
  "bigint", "boolean", "constructor", "declare", "get", "intrinsic", "module", "require", "number",
  "set", "string", "symbol", "type", "from", "of", "undefined", "unknown", "never", "object",
]);

function sealEscapeDoc(text: string): string {
  return text.replace(/\*\//g, "*\\/").replace(/[\r\n\u2028\u2029]+/g, " ");
}

function unwrapParamType(d: ChDtype): { readonly inner: ChDtype; readonly nullable: boolean } {
  let cur = d;
  let nullable = false;
  for (;;) {
    if (cur.kind === "nullable") {
      nullable = true;
      cur = cur.inner;
    } else if (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
      cur = cur.inner;
    } else {
      return { inner: cur, nullable };
    }
  }
}

function sealedParamScalarTs(d: ChDtype, used: Set<string>): string {
  switch (d.kind) {
    case "bool": return "boolean";
    case "int": return d.bits > 32 ? "bigint | number" : "number | bigint";
    case "float": return "number";
    case "decimal":
      used.add("DecimalValue");
      return "string | number | bigint | DecimalValue";
    case "string":
    case "uuid":
    case "ipv4":
    case "ipv6":
      return "string";
    case "date":
      used.add("DateValue");
      return "string | Date | DateValue";
    case "datetime":
    case "datetime64":
      used.add("InstantValue");
      return "string | Date | InstantValue";
    case "enum":
      return d.members.map(([label]) => JSON.stringify(label)).join(" | ");
    default:
      used.add("BindValue");
      return "BindValue";
  }
}

function sealedParamDtypeTs(d: ChDtype, used: Set<string>): string {
  const { inner, nullable } = unwrapParamType(d);
  if (inner.kind === "array") {
    const elemTs = sealedParamDtypeTs(inner.item, used);
    return `readonly (${elemTs})[]`;
  }
  const base = sealedParamScalarTs(inner, used);
  return nullable ? `${base} | null` : base;
}

function sealedParamTs(rawType: string, many: boolean | undefined, used: Set<string>): string {
  const parsed = parseDtype(rawType);
  const { inner } = unwrapParamType(parsed);
  if (many && inner.kind !== "array") {
    const elemTs = sealedParamDtypeTs(parsed, used);
    return `readonly (${elemTs})[]`;
  }
  return sealedParamDtypeTs(parsed, used);
}

function sealedColTypeTs(rawType: string, used: Set<string>): string {
  const dtype = parseDtype(rawType);
  const of = (d: ChDtype): string => {
    const add = (text: string): string => (used.add(/^\w+/.exec(text)![0]!), text);
    switch (d.kind) {
      case "bool": return add("TBool");
      case "int": return add(`TInt<${d.bits}, ${d.signed}>`);
      case "float": return add("TFloat");
      case "decimal": return add("TDecimal");
      case "string": return add("TStr");
      case "date": return add("TDate");
      case "datetime":
      case "datetime64": return add("TTime");
      case "enum": return add(`TEnum<${d.members.map(([label]) => JSON.stringify(label)).join(" | ")}>`);
      case "uuid": return add("TUuid");
      case "ipv4":
      case "ipv6": return add("TIp");
      case "geo": return add(`TGeo<${JSON.stringify(d.geo)}>`);
      case "lowCardinality":
      case "simpleAggregateFunction":
      case "nullable":
        return of(d.inner);
      case "array": return add(`TArray<${of(d.item)}, ${isNull(d.item)}>`);
      case "map": return add(isNull(d.value) ? `TMap<${of(d.key)}, ${of(d.value)}, true>` : `TMap<${of(d.key)}, ${of(d.value)}>`);
      case "json": return add("TJson");
      case "tuple": {
        if (d.elements.length === 0) return add("TOpaque");
        const items = d.elements.map((el) => `${add("ColType")}<${of(el.dtype)}, ${isNull(el.dtype)}>`);
        const namedFields = d.elements
          .map((el, i) => (el.name !== undefined ? `readonly ${SEAL_TYPE_PROP(el.name)}: ${items[i]}` : undefined))
          .filter((entry): entry is string => entry !== undefined);
        return namedFields.length > 0
          ? add(`TTuple<readonly [${items.join(", ")}], { ${namedFields.join("; ")} }>`)
          : add(`TTuple<readonly [${items.join(", ")}]>`);
      }
      case "opaque":
        return d.text === "JSON" || /^JSON\(/.test(d.text) ? add("TJson") : add("TOpaque");
      default:
        return add("TOpaque");
    }
  };
  const isNull = (d: ChDtype): boolean =>
    d.kind === "nullable" || ((d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") && isNull(d.inner));
  used.add("ColType");
  return `ColType<${of(dtype)}, ${isNull(dtype)}>`;
}

/** Generate a TypeScript `.d.ts` declaration mapping sealed query aliases to parameter, row, and options contracts (`chdf/seal`, §12.2, decision 0170). */
export const sealedTypesOf: (
  manifest: SealManifestInput,
  typeName?: string,
  contracts?: string,
  options?: SealedTypesOptions,
) => string = /* @__PURE__ */ takes(
  "sealedTypesOf",
  "4 docs",
  (
    manifest: SealManifestInput,
    typeName = "SealedQueries",
    contracts = "@chdf/chdf",
    options?: SealedTypesOptions,
  ): string => {
    if (typeof typeName !== "string" || !SEAL_TYPE_NAME_RE.test(typeName) || RESERVED_TS_WORDS.has(typeName)) {
      fail("E-TYPE", `sealedTypesOf() typeName must be a valid non-reserved TypeScript identifier, got ${JSON.stringify(typeName)}.`);
    }
    if (typeof contracts !== "string" || !contracts.length || /[\r\n\0]/.test(contracts)) {
      fail("E-TYPE", `sealedTypesOf() contracts module path must be a non-empty single-line string.`);
    }
    if (options !== undefined) {
      if (options === null || typeof options !== "object" || Array.isArray(options)) {
        fail("E-TYPE", "sealedTypesOf() options must be a plain object.");
      }
      if (options.docs !== undefined && typeof options.docs !== "boolean") {
        fail("E-TYPE", "sealedTypesOf({ docs }) must be a boolean.");
      }
    }
    const docs = options?.docs === true;
    const verified = verifyManifest(manifest);
    const entryByHash = new Map(verified.queries.map((q) => [q.hash, q] as const));
    const used = new Set<string>();

    const renderParams = (
      parameters: readonly {
        readonly name: string;
        readonly type: string;
        readonly required: boolean;
        readonly many?: true;
        readonly options?: string;
        readonly serverOnly?: true;
      }[],
      indent: string,
      searchParam?: string,
    ): string => {
      const clientParams = parameters.filter((p) => !p.serverOnly);
      if (clientParams.length === 0) return "Readonly<Record<string, never>>";
      const lines = clientParams.map((p) => {
        const ts = sealedParamTs(p.type, p.many, used);
        const propLine = p.required
          ? `${indent}  readonly ${SEAL_TYPE_PROP(p.name)}: ${ts};`
          : `${indent}  readonly ${SEAL_TYPE_PROP(p.name)}?: ${ts} | undefined;`;
        if (!docs) return propLine;
        const notes = [p.type, p.required ? "required" : "optional"];
        if (p.many) notes.push("many");
        if (p.options) notes.push("options");
        if (searchParam === p.name) notes.push("search");
        return `${indent}  /** ${sealEscapeDoc(notes.join(", "))} */\n${propLine}`;
      });
      return `{\n${lines.join("\n")}\n${indent}}`;
    };

    const renderRow = (columns: readonly { readonly name: string; readonly type: string }[], indent: string): string => {
      if (columns.length === 0) return "Readonly<Record<string, never>>";
      const lines = columns.map((c) => {
        const colTs = sealedColTypeTs(c.type, used);
        const line = `${indent}  readonly ${SEAL_TYPE_PROP(c.name)}: ${colTs};`;
        return docs ? `${indent}  /** ${sealEscapeDoc(c.type)} */\n${line}` : line;
      });
      return `{\n${lines.join("\n")}\n${indent}}`;
    };

    const internalOptionHashes = new Set<string>();
    for (const entry of verified.queries) {
      for (const p of entry.parameters) {
        if (p.options !== undefined) {
          const opt = entryByHash.get(p.options);
          if (opt && opt.alias === `${entry.alias}__options__${p.name}`) {
            internalOptionHashes.add(opt.hash);
          }
        }
      }
    }

    const entryLines: string[] = [];
    for (const entry of verified.queries) {
      if (internalOptionHashes.has(entry.hash)) continue;
      const optEntries = entry.parameters
        .filter((p) => p.options !== undefined && entryByHash.has(p.options))
        .map((p) => {
          const opt = entryByHash.get(p.options!)!;
          const optParams = renderParams(opt.parameters, "        ", opt.searchParam);
          const optRow = renderRow(opt.columns, "        ");
          return `      readonly ${SEAL_TYPE_PROP(p.name)}: {\n        readonly params: ${optParams};\n        readonly row: ${optRow};\n      };`;
        });
      const paramsBlock = renderParams(entry.parameters, "    ", entry.searchParam);
      const rowBlock = renderRow(entry.columns, "    ");
      const optionsBlock = optEntries.length > 0 ? `\n    readonly options: {\n${optEntries.join("\n")}\n    };` : "";
      const body = `  readonly ${SEAL_TYPE_PROP(entry.alias)}: {\n    readonly params: ${paramsBlock};\n    readonly row: ${rowBlock};${optionsBlock}\n  };`;
      if (docs) {
        const detail = [
          `hash ${entry.hash.slice(0, 12)}`,
          entry.cacheTtlSeconds !== undefined ? `ttl ${entry.cacheTtlSeconds}s` : undefined,
        ]
          .filter(Boolean)
          .join(", ");
        entryLines.push(`  /** Sealed query ${sealEscapeDoc(entry.alias)} (${detail}). */\n${body}`);
      } else {
        entryLines.push(body);
      }
    }

    const header = [
      "// Generated by chdf seal --types (do not edit manually).",
      ...(used.size > 0 ? [`import type { ${[...used].sort().join(", ")} } from ${JSON.stringify(contracts)};`] : []),
      "",
    ].join("\n");
    const typeBody = entryLines.length > 0 ? `{\n${entryLines.join("\n")}\n}` : "Record<string, never>";
    return `${header}export type ${typeName} = ${typeBody};\n`;
  },
);
