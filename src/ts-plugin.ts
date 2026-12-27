// TypeScript Language Service Plugin for chdf (`@chdf/chdf/ts-plugin`, #359, #367, decision 0119).
//
// Configure in tsconfig.json:
//   {
//     "compilerOptions": {
//       "plugins": [{ "name": "@chdf/chdf/ts-plugin", "catalog": "./catalog.json" }]
//     }
//   }
//
// Features:
// 1. Concise QuickInfo hover signatures + compact Frame/LocalFrame schema cards enriched with
//    plain-English `chdf/guide` summaries & pulled `catalog.json` column metadata.
// 2. Active-frame column, built-in, reduction, and keyword completions inside `expr`...`` and
//    `where`...`` tagged template literals (including callback-free `groupBy().agg()`,
//    `resample().agg()`, `LocalFrame`, and 2-arg join `where: (l, r) => ...`).
// 3. Inline diagnostics + `Cmd+.` Quick Fixes inside `expr`...`` and `where`...`` (column typo
//    replacements, `==` -> `=`, and reduction-in-`where` conversion).
// 4. Hover QuickInfo, Go-to-Definition, and 2020 semantic token highlighting inside `expr`/`where`.
// 5. ClickHouse scalar & aggregate function completions + descriptions on `fn.<name>` and
//    `aggFn.<name>`, with project-relative `catalog.json` auto-discovery and live `mtime` reload.
// 6. Opt-in schema-diff inlay hints (`inlayHints: true`) on `.assign()`, `.agg()`, and `.select()`.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type ts from "ts-floor";
import type { CatalogSnapshot } from "../spec/contracts.ts";
import { ChdfError, nearest } from "./errors.ts";
import { BUILTINS } from "./expr.ts";
import { FORMULA_HELPERS, REDUCTIONS, parseFormula, type Formula } from "./formula.ts";
import "./guide-packs.ts";
import { lookupDoc, type FunctionDoc } from "./guide.ts";

export interface ChdfPluginConfig {
  /** Path to a `chdf pull` catalog.json snapshot (resolved relative to project root; auto-discovers `./catalog.json` when omitted). */
  readonly catalog?: string;
  /** Optional explicit project directory used to resolve relative `catalog` paths (defaults to `info.project.getCurrentDirectory()`). */
  readonly projectRoot?: string;
  /** Disable hover signature simplification. Default false. */
  readonly disableHoverSimplification?: boolean;
  /** Disable `expr`/`where` formula diagnostics. Default false. */
  readonly disableFormulaDiagnostics?: boolean;
  /** Enable schema-diff inlay hints on `.assign()`, `.agg()`, and `.select()` lines. Default false. */
  readonly inlayHints?: boolean;
}

export interface FormulaColumnInfo {
  readonly name: string;
  readonly typeText: string;
  /** Optional TypeScript symbol backing this column (enables Go-to-Definition inside `expr`/`where`). */
  readonly symbol?: ts.Symbol;
}

export interface FormulaDiagnostic {
  readonly code: number;
  readonly message: string;
  readonly start: number;
  readonly length: number;
  /** Optional replacement text for `Cmd+.` Quick Fix actions. */
  readonly replacement?: { readonly title: string; readonly newText: string; readonly spanStart?: number; readonly spanLength?: number };
}

export const CHDF_DIAG_FORMULA_SYNTAX = 98001;
export const CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE = 98002;
export const CHDF_DIAG_FORMULA_UNKNOWN_COLUMN = 98003;

/** Curated descriptions for common ClickHouse scalar functions on `fn.*`. */
export const KNOWN_SCALAR_FN_DOCS: Readonly<Record<string, string>> = Object.freeze({
  abs: "Absolute value of a number.",
  coalesce: "First non-NULL argument.",
  ifNull: "Second argument when the first is NULL.",
  nullIf: "NULL when both arguments are equal, else the first argument.",
  multiIf: "Branching conditional `multiIf(c1, v1, ..., else)`.",
  least: "Smallest value across arguments.",
  greatest: "Largest value across arguments.",
  clamp: "Clamp value between lower and upper bounds.",
  exp: "Natural exponential `e^x`.",
  log: "Natural logarithm `ln(x)`.",
  ln: "Natural logarithm `ln(x)`.",
  log2: "Base-2 logarithm.",
  log10: "Base-10 logarithm.",
  sqrt: "Square root.",
  cbrt: "Cube root.",
  sin: "Sine (radians).",
  cos: "Cosine (radians).",
  tan: "Tangent (radians).",
  erf: "Gauss error function.",
  erfc: "Complementary Gauss error function.",
  sigmoid: "Logistic sigmoid `1 / (1 + exp(-x))`.",
  floor: "Round down to nearest integer or scale.",
  ceil: "Round up to nearest integer or scale.",
  trunc: "Truncate toward zero.",
  roundBankers: "Round half to even (banker's rounding).",
  isFinite: "True if float is neither Inf nor NaN.",
  isInfinite: "True if float is +Inf or -Inf.",
  toDate: "Convert value to Date.",
  toDate32: "Convert value to Date32.",
  toDateTime: "Convert value to DateTime.",
  toDateTime64: "Convert value to DateTime64(precision[, tz]).",
  toStartOfInterval: "Floor timestamp to an INTERVAL bucket.",
  toStartOfMinute: "Floor timestamp to start of minute.",
  toStartOfHour: "Floor timestamp to start of hour.",
  toStartOfDay: "Floor timestamp to start of day.",
  toStartOfWeek: "Floor timestamp to start of week.",
  toStartOfMonth: "Floor timestamp to start of month.",
  toStartOfQuarter: "Floor timestamp to start of quarter.",
  toStartOfYear: "Floor timestamp to start of year.",
  dateDiff: "Difference between two dates/timestamps in the given unit.",
  dateAdd: "Add an interval to a date or timestamp.",
  dateSub: "Subtract an interval from a date or timestamp.",
  formatDateTime: "Format a timestamp using strftime/Joda patterns.",
  parseDateTimeBestEffort: "Parse a timestamp string in flexible formats.",
  toUnixTimestamp: "Seconds since Unix epoch.",
  toUnixTimestamp64Milli: "Milliseconds since Unix epoch.",
  lowerUTF8: "Lowercase UTF-8 string.",
  upperUTF8: "Uppercase UTF-8 string.",
  substringUTF8: "1-based UTF-8 substring.",
  trimBoth: "Trim leading and trailing whitespace or characters.",
  trimLeft: "Trim leading whitespace or characters.",
  trimRight: "Trim trailing whitespace or characters.",
  leftPadUTF8: "Left-pad UTF-8 string to target length.",
  rightPadUTF8: "Right-pad UTF-8 string to target length.",
  splitByChar: "Split string by single-byte separator into Array(String).",
  splitByString: "Split string by substring separator into Array(String).",
  arrayStringConcat: "Join Array(String) with optional separator.",
  extract: "Extract first regex match or capture group.",
  extractAll: "Extract all regex matches as Array(String).",
  match: "True if string matches RE2 regular expression.",
  replaceOne: "Replace first occurrence of substring.",
  replaceAll: "Replace all occurrences of substring.",
  replaceRegexpOne: "Replace first regex match.",
  replaceRegexpAll: "Replace all regex matches.",
  JSONExtractString: "Extract string field from JSON text.",
  JSONExtractInt: "Extract Int64 field from JSON text.",
  JSONExtractFloat: "Extract Float64 field from JSON text.",
  JSONExtractBool: "Extract Bool field from JSON text.",
  JSONExtractRaw: "Extract raw JSON substring for a field.",
  JSONHas: "True if JSON path exists.",
  JSONLength: "Number of elements/keys in JSON array or object.",
  cityHash64: "Fast 64-bit CityHash.",
  sipHash64: "Keyed/unkeyed 64-bit SipHash.",
  xxHash64: "Fast 64-bit xxHash.",
  farmHash64: "Fast 64-bit FarmHash.",
  MD5: "16-byte MD5 digest.",
  SHA256: "32-byte SHA-256 digest.",
  hex: "Uppercase hexadecimal encoding.",
  unhex: "Decode hexadecimal string to bytes.",
  base64Encode: "Encode string to Base64.",
  base64Decode: "Decode Base64 string.",
  UUIDStringToNum: "Convert UUID string to FixedString(16).",
  UUIDNumToString: "Convert FixedString(16) to UUID string.",
  generateUUIDv4: "Generate a random UUIDv4.",
  IPv4NumToString: "Format IPv4 integer as dotted string.",
  IPv4StringToNum: "Parse IPv4 string to UInt32.",
  IPv6NumToString: "Format IPv6 bytes as string.",
  IPv6StringToNum: "Parse IPv6 string to FixedString(16).",
  arrayJoin: "Explode array elements into separate rows.",
  arrayMap: "Apply lambda to each element of an array.",
  arrayFilter: "Keep array elements satisfying a lambda.",
  arrayDistinct: "Unique elements of an array.",
  arraySort: "Sort array elements ascending.",
  arrayReverse: "Reverse array order.",
  arrayFlatten: "Flatten nested arrays by one level.",
  arrayReduce: "Apply an aggregate function across array elements.",
  has: "True if array contains element.",
  hasAny: "True if two arrays share any element.",
  hasAll: "True if first array contains all elements of second.",
  mapKeys: "Array of keys in a Map.",
  mapValues: "Array of values in a Map.",
  mapContains: "True if Map contains key.",
  tuple: "Construct a Tuple from expressions.",
  tupleElement: "Extract 1-based or named element from a Tuple.",
  bitAnd: "Bitwise AND.",
  bitOr: "Bitwise OR.",
  bitXor: "Bitwise XOR.",
  bitNot: "Bitwise NOT.",
  bitShiftLeft: "Bitwise left shift.",
  bitShiftRight: "Bitwise right shift.",
  greatCircleDistance: "Great-circle distance in meters on a sphere.",
  geoDistance: "WGS-84 geodesic distance in meters.",
  bar: "ASCII horizontal bar chart string.",
  formatReadableSize: "Format byte count as human-readable size.",
  formatReadableQuantity: "Format large number as human-readable quantity.",
  version: "ClickHouse server version string.",
  currentDatabase: "Current default database name.",
});

/** Curated descriptions for common ClickHouse aggregate functions on `aggFn.*`. */
export const KNOWN_AGG_FN_DOCS: Readonly<Record<string, string>> = Object.freeze({
  count: "Count rows or non-NULL values.",
  countIf: "Count rows satisfying a predicate.",
  sum: "Sum numeric values.",
  sumIf: "Sum numeric values where predicate holds.",
  avg: "Arithmetic mean.",
  avgIf: "Arithmetic mean where predicate holds.",
  avgWeighted: "Weighted arithmetic mean.",
  min: "Minimum value.",
  minIf: "Minimum value where predicate holds.",
  max: "Maximum value.",
  maxIf: "Maximum value where predicate holds.",
  argMin: "Value of `arg` at minimum `val`.",
  argMax: "Value of `arg` at maximum `val`.",
  any: "Arbitrary first encountered value.",
  anyLast: "Arbitrary last encountered value.",
  anyHeavy: "Frequent (heavy-hitter) value.",
  topK: "Approximate top-K most frequent values as Array.",
  topKWeighted: "Weighted approximate top-K values as Array.",
  groupArray: "Collect values into an Array.",
  groupArrayIf: "Collect values into an Array where predicate holds.",
  groupUniqArray: "Collect distinct values into an Array.",
  groupArraySample: "Reservoir-sample values into an Array.",
  groupArraySorted: "Collect top-N smallest values into a sorted Array.",
  uniq: "Approximate distinct count (adaptive sampling).",
  uniqIf: "Approximate distinct count where predicate holds.",
  uniqExact: "Exact distinct count.",
  uniqCombined: "Approximate distinct count (HyperLogLog + hash).",
  uniqHLL12: "Approximate distinct count (HyperLogLog 12-bit).",
  uniqTheta: "Approximate distinct count with set operations (Theta sketch).",
  quantile: "Approximate quantile (reservoir/TDigest).",
  quantiles: "Multiple approximate quantiles in one pass.",
  quantileExact: "Exact quantile (R-7 interpolation).",
  quantileExactWeighted: "Exact weighted quantile.",
  quantileTDigest: "Approximate quantile via TDigest sketch.",
  median: "Approximate median (0.5 quantile).",
  stddevPop: "Population standard deviation.",
  stddevSamp: "Sample standard deviation.",
  varPop: "Population variance.",
  varSamp: "Sample variance.",
  covarPop: "Population covariance.",
  covarSamp: "Sample covariance.",
  corr: "Pearson correlation coefficient.",
  skewPop: "Population skewness.",
  skewSamp: "Sample skewness.",
  kurtPop: "Population kurtosis.",
  kurtSamp: "Sample kurtosis.",
  histogram: "Adaptive histogram bin boundaries and counts.",
  entropy: "Shannon entropy of values.",
  simpleLinearRegression: "Ordinary least squares `(slope, intercept)`.",
  stochasticLinearRegression: "Stochastic gradient descent linear regression.",
  retention: "Cohort retention bitmap across boolean conditions.",
  windowFunnel: "Maximum ordered event chain within a time window.",
  sequenceMatch: "True if timestamped events match a regex-like pattern.",
  sequenceCount: "Count non-overlapping pattern matches in timestamped events.",
  deltaSum: "Sum of positive consecutive deltas (monotonic counters).",
  deltaSumTimestamp: "Sum of positive deltas ordered by timestamp.",
  exponentialMovingAverage: "Exponentially weighted moving average by time.",
  exponentialTimeDecayedAvg: "Time-decayed weighted average.",
});

const FORMULA_KEYWORDS = ["and", "or", "not", "true", "false", "null", "in", "between", "is", "like", "ilike"] as const;
const FORMULA_STRICT_KEYWORD_SET = new Set<string>(["and", "or", "not", "true", "false", "null"]);
const FORMULA_CONTEXT_KEYWORD_SET = new Set<string>(["in", "between", "is", "like", "ilike"]);
const FORMULA_HELPER_SET = new Set<string>(FORMULA_HELPERS);
const FORMULA_SCOPE_METHODS = new Set<string>(["where", "distinct", "over", "cum", "roll"]);
const REDUCTION_SET = new Set<string>(REDUCTIONS);
const BUILTIN_NAMES = Object.freeze(Object.keys(BUILTINS));
const BUILTIN_SET = new Set<string>(BUILTIN_NAMES);
const FORMULA_BUILTIN_NAMES = Object.freeze(
  BUILTIN_NAMES.filter((b) => b !== "arr.map" && b !== "arr.filter" && b !== "arr.exists" && b !== "arr.all"),
);
const FRAME_VERB_METHODS = new Set([
  "filter", "qualify", "select", "selectMatching", "assign", "assignEach", "drop", "dropMatching", "rename", "renameWith", "sortBy", "groupBy", "agg", "count", "countBy", "withTotals", "withRollup", "withCube", "pivot", "resample",
  "join", "leftJoin", "fullJoin", "crossJoin", "semiJoin", "antiJoin", "asofJoin", "having", "distinct",
  "distinctValues", "valueCounts", "limitBy", "topN", "latestBy", "expect", "withRoles", "window", "union", "unionByName", "dedup",
  "tap", "pipe", "roll", "cum", "over", "limit", "nanToNull", "fillNull", "dropNull", "cast",
  "final", "sample", "explode", "unpivot", "last", "bind", "cached", "untyped", "typed", "insertInto",
  "summarize", "rollup", "values", "scalar", "exists", "count", "describe", "head", "show", "collect",
]);

// Semantic token encodings matching TypeScript classifier2020 (`((typeIdx + 1) << 8) | modifierSet`)
const SEM_TOKEN_COLUMN = ((9 + 1) << 8) | (1 << 3); // property + readonly
const SEM_TOKEN_FUNCTION = ((10 + 1) << 8) | (1 << 4); // function + defaultLibrary
const SEM_TOKEN_NAMESPACE = ((3 + 1) << 8) | (1 << 4); // namespace + defaultLibrary
const SEM_TOKEN_KEYWORD = ((8 + 1) << 8) | (1 << 3); // enumMember + readonly (distinct from string)

// ---- QuickInfo hover simplification + schema cards --------------------------

function replaceBalancedGeneric(text: string, name: string, formatInner: (inner: string) => string): string {
  const re = new RegExp(`\\b${name}<`, "g");
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const openIdx = start + name.length;
    let depth = 0;
    let i = openIdx;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "<") depth++;
      else if (ch === ">") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) {
      out += text.slice(pos, start) + formatInner(text.slice(openIdx + 1));
      return out;
    }
    out += text.slice(pos, start) + formatInner(text.slice(openIdx + 1, i));
    pos = i + 1;
    re.lastIndex = pos;
  }
  return out + text.slice(pos);
}

function stripMethodTypeParams(text: string): string {
  const re = /(\b[A-Za-z_]\w*)\s*</g;
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 0;
    let i = openIdx;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "<") depth++;
      else if (ch === ">") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) break;
    if (text[i + 1] === "(" && i - openIdx >= 6) {
      out += text.slice(pos, m.index + m[1]!.length);
      pos = i + 1;
      re.lastIndex = pos;
    }
  }
  return out + text.slice(pos);
}

function stripCallSigTypeParams(text: string): string {
  const re = /(^|[{;]\s*)</g;
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 0;
    let i = openIdx;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "<") depth++;
      else if (ch === ">") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) break;
    if (text[i + 1] === "(" && i - openIdx >= 6) {
      out += text.slice(pos, m.index + m[1]!.length);
      pos = i + 1;
      re.lastIndex = pos;
    }
  }
  return out + text.slice(pos);
}

function splitTopLevelArgs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ">" || ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function cleanChdfTypeAtoms(raw: string): string {
  let s = raw;
  s = replaceBalancedGeneric(s, "ColType", (inner) => splitTopLevelArgs(inner)[0] ?? inner.trim());
  s = replaceBalancedGeneric(s, "TInt", (inner) => {
    const parts = splitTopLevelArgs(inner);
    const bits = parts[0] ?? "64";
    const signed = parts[1] !== "false";
    return `${signed ? "Int" : "UInt"}${bits}`;
  });
  s = replaceBalancedGeneric(s, "TStr", (inner) => {
    const parts = splitTopLevelArgs(inner);
    const brand = parts[1]?.trim();
    if (
      brand &&
      brand !== "string" &&
      brand !== "any" &&
      brand !== "never" &&
      brand !== "unknown" &&
      brand !== '""' &&
      brand !== "''"
    ) {
      return `String<${brand}>`;
    }
    return "String";
  });
  s = replaceBalancedGeneric(s, "TEnum", (inner) => `Enum(${inner.length > 36 ? `${inner.slice(0, 33)}…` : inner})`);
  s = replaceBalancedGeneric(s, "TArray", (inner) => `Array(${splitTopLevelArgs(inner)[0] ?? inner.trim()})`);
  s = replaceBalancedGeneric(s, "TMap", (inner) => `Map(${inner.trim()})`);
  s = replaceBalancedGeneric(s, "TTuple", (inner) => {
    const stripped = inner.trim().replace(/^readonly\s+/, "").replace(/^\[([\s\S]*)\]$/, "$1").trim();
    return stripped ? `Tuple(${stripped})` : "Tuple";
  });
  s = s
    .replace(/\bTStr\b/g, "String")
    .replace(/\bTBool\b/g, "Bool")
    .replace(/\bTFloat\b/g, "Float64")
    .replace(/\bTDecimal\b/g, "Decimal")
    .replace(/\bTDate\b/g, "Date")
    .replace(/\bTTime\b/g, "DateTime")
    .replace(/\bTUuid\b/g, "UUID")
    .replace(/\bTIp\b/g, "IP")
    .replace(/\bTJson\b/g, "JSON")
    .replace(/\bTTuple\b/g, "Tuple")
    .replace(/\bTOpaque\b/g, "Opaque")
    .replace(/\bTAny\b/g, "Any");
  return s;
}

export type SemanticHoverInfo =
  | {
      readonly kind: "table";
      readonly columns: readonly FormulaColumnInfo[];
      readonly measures: readonly string[];
      readonly dimensions: readonly string[];
    }
  | {
      readonly kind: "model";
      readonly tables: readonly {
        readonly name: string;
        readonly columns: number;
        readonly measures: number;
        readonly dimensions: number;
      }[];
    };

function formatSchemaCard(columns: readonly FormulaColumnInfo[], maxCols = 10): string {
  const shown = columns.slice(0, maxCols).map((c) => `- \`${c.name}\`: ${c.typeText}`);
  if (columns.length > maxCols) shown.push(`- … +${columns.length - maxCols} more`);
  return `Columns (${columns.length}):\n${shown.join("\n")}`;
}

function formatSemanticTableCard(info: Extract<SemanticHoverInfo, { readonly kind: "table" }>): string {
  const sections: string[] = [];
  if (info.columns.length) sections.push(formatSchemaCard(info.columns));
  if (info.measures.length) sections.push(`Measures (${info.measures.length}): ${info.measures.map((m) => `\`${m}\``).join(", ")}`);
  if (info.dimensions.length) sections.push(`Dimensions (${info.dimensions.length}): ${info.dimensions.map((d) => `\`${d}\``).join(", ")}`);
  return sections.join("\n\n");
}

function formatSemanticModelCard(info: Extract<SemanticHoverInfo, { readonly kind: "model" }>, maxTables = 12): string {
  const shown = info.tables.slice(0, maxTables).map((t) => {
    const details = [`${t.columns} col${t.columns === 1 ? "" : "s"}`];
    if (t.measures > 0) details.push(`${t.measures} measure${t.measures === 1 ? "" : "s"}`);
    if (t.dimensions > 0) details.push(`${t.dimensions} dim${t.dimensions === 1 ? "" : "s"}`);
    return `- \`${t.name}\` (${details.join(", ")})`;
  });
  if (info.tables.length > maxTables) shown.push(`- … +${info.tables.length - maxTables} more`);
  return `Semantic tables (${info.tables.length}):\n${shown.join("\n")}`;
}

function formatCompactSchemaHeader(columns: readonly FormulaColumnInfo[], maxInline = 4): string {
  const inline = columns.slice(0, maxInline).map((c) => `${c.name}: ${c.typeText}`);
  if (columns.length > maxInline) inline.push(`+${columns.length - maxInline} more`);
  return `{ ${inline.join(", ")} }`;
}

function pickGuideDoc(symbolName: string, rawDisplay: string): FunctionDoc | null {
  if (!symbolName) return null;
  if (
    rawDisplay.includes("CatalogTable<") ||
    rawDisplay.includes("TableHandle<") ||
    rawDisplay.includes("UnopenedTable") ||
    rawDisplay.includes("SemanticModel<") ||
    rawDisplay.includes("SemanticTable<")
  ) {
    return null;
  }
  const looksCallable =
    rawDisplay.includes("(") ||
    rawDisplay.includes("=>") ||
    rawDisplay.startsWith("(method)") ||
    rawDisplay.startsWith("function ") ||
    /^(?:str|dt|arr|bytes|ts|exact|law|build|fn|aggFn|t|param|qf|macro|futures|otel|analytics|genai|ops)\./.test(symbolName) ||
    /\b(ts|exact|law|build|fn|aggFn|t|param|qf|macro|futures|otel|analytics|genai|ops)\b/.test(symbolName);
  if (!looksCallable) return null;
  const hits = lookupDoc(symbolName);
  if (!hits.length) return null;
  if (hits.length === 1) return hits[0]!;
  if (/\bFrame</.test(rawDisplay) || /\(method\)\s+Frame\b/.test(rawDisplay)) {
    return hits.find((h) => h.category === "verb" || h.category === "terminal") ?? hits[0]!;
  }
  if (/\b(?:CoreOps|OrderOps|NumericOps|FloatOps|BoolOps|CommonKernels|OrderKernels|NumericKernels|BoolKernels|StringKernels|AggOps|TimeAccessors)\b/.test(rawDisplay)) {
    return hits.find((h) => h.category === "operator") ?? hits[0]!;
  }
  if (/\b(?:StringAccessors|DateAccessors|ArrayAccessors|MapAccessors|BytesAccessors|JsonAccessors|TupleAccessors)\b/.test(rawDisplay) || symbolName.includes(".")) {
    return hits.find((h) => h.category === "builtin" || h.category === "helper" || h.category === "pack") ?? hits[0]!;
  }
  return hits.find((h) => h.category === "constructor" || h.category === "helper" || h.category === "pack") ?? hits[0]!;
}

const CHDF_TYPE_SIGNAL = /\b(?:Frame|LocalFrame|FrameLike|SameFrame|FrameFn|AnyFrame|SchemaOfFrame|CatalogTable|TableHandle|UnopenedTable|SemanticTable|SemanticModel|RowExpr|AggExpr|Expr|ColType|SchemaOfSpec|DynamicSchema|CoreOps|OrderOps|NumericOps|FloatOps|BoolOps|CommonKernels|OrderKernels|NumericKernels|BoolKernels|StringKernels|AggOps|StringAccessors|TimeAccessors|DateAccessors|ArrayAccessors|MapAccessors|BytesAccessors|JsonAccessors|TupleAccessors|FnNamespace|AggFnNamespace|QfNamespace|MacroNamespace|FuturesNamespace|OtelNamespace|AnalyticsNamespace|GenAiNamespace|OpsNamespace|PackAssign|PackAggSchema|PackSingleFloat|PackFloatFields|PackSolverSchema|PackAsofSchema|PackNumExpr|PackIntExpr|PackFloatExpr|PackStrExpr|PackNumInput|WindowSpec|TypeSpec|TypeSpecs|LawSpec|Val|Typed)\b/;

/**
 * Simplify verbose chdf TypeScript QuickInfo display text, format compact Frame/LocalFrame/Table/Semantic
 * schema cards when column types are provided, and enrich missing JSDoc from `chdf/guide`.
 * Returns `null` when the hover is unrelated to chdf types/symbols.
 */
export function simplifyChdfQuickInfo(
  rawDisplay: string,
  symbolName: string,
  existingDocs: string,
  frameColumns?: readonly FormulaColumnInfo[],
  semanticInfo?: SemanticHoverInfo,
): { readonly display: string; readonly docs: string } | null {
  const isChdf =
    CHDF_TYPE_SIGNAL.test(rawDisplay) ||
    Boolean(frameColumns && frameColumns.length > 0 && /\b(?:Table|TableHandle|UnopenedTable)\b/.test(rawDisplay)) ||
    Boolean(KNOWN_SCALAR_FN_DOCS[symbolName] && rawDisplay.includes("ScalarFnCall")) ||
    Boolean(KNOWN_AGG_FN_DOCS[symbolName] && rawDisplay.includes("AggFnCall"));
  if (!isChdf) return null;

  const isValueDisplay = !rawDisplay.startsWith("(method)") && !rawDisplay.startsWith("function ");
  const isFrameValue =
    isValueDisplay &&
    Boolean(frameColumns && frameColumns.length > 0) &&
    /\b(?:Frame|LocalFrame|CatalogTable|TableHandle|UnopenedTable|Table)(?:<|\b)/.test(rawDisplay);
  const isSemanticTableValue =
    isValueDisplay && semanticInfo?.kind === "table" && /\bSemanticTable</.test(rawDisplay);
  const isSemanticModelValue =
    isValueDisplay && semanticInfo?.kind === "model" && /\bSemanticModel</.test(rawDisplay);

  let s = cleanChdfTypeAtoms(rawDisplay).replace(/\s+/g, " ").trim();
  s = replaceBalancedGeneric(s, "RowExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "AggExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "Expr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "NoInfer", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "SameFrame", () => "SameFrame");
  s = replaceBalancedGeneric(s, "FrameFn", () => "FrameFn");
  s = replaceBalancedGeneric(s, "SchemaOfFrame", () => "Schema");
  s = replaceBalancedGeneric(s, "PackAggSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "PackAssign", () => "Schema");
  s = replaceBalancedGeneric(s, "PackSingleFloat", () => "Schema");
  s = replaceBalancedGeneric(s, "PackFloatFields", () => "Schema");
  s = replaceBalancedGeneric(s, "PackSolverSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "PackAsofSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "Frame", () =>
    isFrameValue && frameColumns ? `Frame ${formatCompactSchemaHeader(frameColumns)}` : "Frame",
  );
  s = replaceBalancedGeneric(s, "LocalFrame", () =>
    isFrameValue && frameColumns ? `LocalFrame ${formatCompactSchemaHeader(frameColumns)}` : "LocalFrame",
  );
  s = replaceBalancedGeneric(s, "CatalogTable", () =>
    isFrameValue && frameColumns ? `Table ${formatCompactSchemaHeader(frameColumns)}` : "Table",
  );
  s = replaceBalancedGeneric(s, "TableHandle", () =>
    isFrameValue && frameColumns ? `TableHandle ${formatCompactSchemaHeader(frameColumns)}` : "TableHandle",
  );
  s = replaceBalancedGeneric(s, "UnopenedTable", () =>
    isFrameValue && frameColumns ? `UnopenedTable ${formatCompactSchemaHeader(frameColumns)}` : "UnopenedTable",
  );
  s = replaceBalancedGeneric(s, "Table", () =>
    isFrameValue && frameColumns ? `Table ${formatCompactSchemaHeader(frameColumns)}` : "Table",
  );
  if (isFrameValue && frameColumns && /\b(?:TableHandle|UnopenedTable)$/.test(s)) {
    s = `${s} ${formatCompactSchemaHeader(frameColumns)}`;
  }
  s = replaceBalancedGeneric(s, "SemanticTable", () =>
    isSemanticTableValue && semanticInfo?.kind === "table" && semanticInfo.columns.length > 0
      ? `SemanticTable ${formatCompactSchemaHeader(semanticInfo.columns)}`
      : "SemanticTable",
  );
  s = replaceBalancedGeneric(s, "SemanticModel", () =>
    isSemanticModelValue && semanticInfo?.kind === "model" && semanticInfo.tables.length > 0
      ? `SemanticModel (${semanticInfo.tables.length} table${semanticInfo.tables.length === 1 ? "" : "s"})`
      : "SemanticModel",
  );
  s = replaceBalancedGeneric(s, "SchemaOfSpec", () => "Schema");
  s = replaceBalancedGeneric(s, "CatalogOfFrames", () => "Catalog");
  s = replaceBalancedGeneric(s, "Catalog", () => "Catalog");
  s = replaceBalancedGeneric(s, "Connection", () => "Connection");
  s = replaceBalancedGeneric(s, "RowOf", () => "Row");
  s = stripMethodTypeParams(s);
  s = stripCallSigTypeParams(s);
  if (s.length > 400) {
    const cut = s.slice(0, 397);
    const boundary = Math.max(cut.lastIndexOf(", "), cut.lastIndexOf(" | "), cut.lastIndexOf(" "));
    s = `${(boundary >= 300 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
  }

  let docs = existingDocs.trim();
  if (isFrameValue && frameColumns && frameColumns.length > 0) {
    const card = formatSchemaCard(frameColumns);
    docs = docs ? `${docs}\n\n${card}` : card;
  } else if (isSemanticTableValue && semanticInfo?.kind === "table") {
    const card = formatSemanticTableCard(semanticInfo);
    if (card) docs = docs ? `${docs}\n\n${card}` : card;
  } else if (isSemanticModelValue && semanticInfo?.kind === "model" && semanticInfo.tables.length > 0) {
    const card = formatSemanticModelCard(semanticInfo);
    docs = docs ? `${docs}\n\n${card}` : card;
  } else if (!docs) {
    if (rawDisplay.includes("ScalarFnCall") && KNOWN_SCALAR_FN_DOCS[symbolName]) {
      docs = `ClickHouse scalar function: ${KNOWN_SCALAR_FN_DOCS[symbolName]}`;
    } else if (rawDisplay.includes("AggFnCall") && KNOWN_AGG_FN_DOCS[symbolName]) {
      docs = `ClickHouse aggregate function: ${KNOWN_AGG_FN_DOCS[symbolName]}`;
    } else {
      const hit = pickGuideDoc(symbolName, rawDisplay);
      if (hit) docs = hit.example ? `${hit.summary}\n\nExample: \`${hit.example}\`` : hit.summary;
    }
  }
  return { display: s, docs };
}

// ---- Formula (`expr` / `where`) AST helpers ---------------------------------

function resolveFormulaImportAlias(tsLib: typeof ts, sf: ts.SourceFile, localName: string): "expr" | "where" | null {
  for (const stmt of sf.statements) {
    if (!tsLib.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) continue;
    if (!tsLib.isNamedImports(stmt.importClause.namedBindings)) continue;
    for (const spec of stmt.importClause.namedBindings.elements) {
      if (spec.name.text === localName) {
        const exported = spec.propertyName?.text ?? spec.name.text;
        if (exported === "expr" || exported === "where") return exported;
      }
    }
  }
  return null;
}

function templateTagKind(
  tsLib: typeof ts,
  node: ts.TaggedTemplateExpression,
  checker?: ts.TypeChecker,
): "expr" | "where" | null {
  const tag = node.tag;
  if (checker) {
    const tagType = checker.getTypeAtLocation(tag);
    const sigs = tagType.getCallSignatures();
    if (sigs.length > 0) {
      for (const sig of sigs) {
        const p0 = sig.parameters[0];
        if (!p0) continue;
        const p0Type = checker.typeToString(checker.getTypeOfSymbolAtLocation(p0, tag));
        if (p0Type !== "TemplateStringsArray") continue;
        const ret = sig.getReturnType();
        const props = ret.getProperties();
        if (props.some((p) => p.name.includes("formulaTag"))) return "expr";
        if (!props.some((p) => p.name === "raw") && props.some((p) => p.name === "eq")) {
          const dtypeProp = props.find((p) => p.name.includes("dtypeTag"));
          if (dtypeProp) {
            const dtypeType = checker.getTypeOfSymbolAtLocation(dtypeProp, tag);
            const tProp = dtypeType.getProperty("t");
            const isBool =
              (tProp !== undefined && checker.typeToString(checker.getTypeOfSymbolAtLocation(tProp, tag)) === '"bool"') ||
              checker.typeToString(dtypeType) === "TBool";
            if (isBool) return "where";
          }
        }
      }
      return null;
    }
  }
  if (tsLib.isIdentifier(tag)) {
    if (tag.text === "expr" || tag.text === "where") return tag.text;
    const sf = node.getSourceFile();
    if (sf) return resolveFormulaImportAlias(tsLib, sf, tag.text);
  } else if (tsLib.isPropertyAccessExpression(tag)) {
    if (tag.name.text === "expr" || tag.name.text === "where") return tag.name.text;
  }
  return null;
}

interface TemplateSegments {
  readonly strings: string[];
  /** Absolute source start offset of each raw string segment inside the TS file. */
  readonly segmentStarts: number[];
}

function extractTemplateSegments(tsLib: typeof ts, template: ts.TemplateLiteral): TemplateSegments {
  if (tsLib.isNoSubstitutionTemplateLiteral(template)) {
    return { strings: [template.text], segmentStarts: [template.getStart() + 1] };
  }
  const strings: string[] = [template.head.text];
  const segmentStarts: number[] = [template.head.getStart() + 1];
  for (const span of template.templateSpans) {
    strings.push(span.literal.text);
    segmentStarts.push(span.literal.getStart() + 1);
  }
  return { strings, segmentStarts };
}

/** Map a character offset inside `strings.join("${…}")` back to an absolute TS source position. */
function mapFormulaOffsetToSource(segments: TemplateSegments, formulaOffset: number): number {
  let cursor = 0;
  for (let i = 0; i < segments.strings.length; i++) {
    const seg = segments.strings[i]!;
    if (i > 0) {
      if (formulaOffset < cursor + 4) return segments.segmentStarts[i]!;
      cursor += 4;
    }
    if (formulaOffset <= cursor + seg.length) {
      return segments.segmentStarts[i]! + (formulaOffset - cursor);
    }
    cursor += seg.length;
  }
  const last = segments.strings.length - 1;
  return segments.segmentStarts[last]! + segments.strings[last]!.length;
}

function collectFormulaNodes(
  tree: Formula,
  names: { text: string; at: number }[],
  calls: { name: string; at: number; windowed: boolean }[],
  windowed = false,
): void {
  if (tree.kind === "name") names.push({ text: tree.text, at: tree.at });
  else if (tree.kind === "named") collectFormulaNodes(tree.value, names, calls, windowed);
  else if (tree.kind === "list") {
    for (const item of tree.items) collectFormulaNodes(item, names, calls, windowed);
  } else if (tree.kind === "call") {
    calls.push({ name: tree.name, at: tree.at, windowed });
    for (const arg of tree.args) collectFormulaNodes(arg, names, calls, windowed);
  } else if (tree.kind === "op") {
    if (tree.name === ".over" || tree.name === ".cum" || tree.name === ".roll") {
      if (tree.args[0]) collectFormulaNodes(tree.args[0], names, calls, true);
      for (let i = 1; i < tree.args.length; i++) collectFormulaNodes(tree.args[i]!, names, calls, false);
    } else {
      for (const arg of tree.args) collectFormulaNodes(arg, names, calls, windowed);
    }
  }
}

export interface JoinFormulaSides {
  readonly leftParam: string;
  readonly rightParam: string;
  readonly leftColumns: readonly FormulaColumnInfo[];
  readonly rightColumns: readonly FormulaColumnInfo[];
}

interface ActiveFormulaContext {
  readonly columns: readonly FormulaColumnInfo[];
  readonly joinSides?: JoinFormulaSides;
}

/**
 * Validate a static `expr` / `where` template against `parseFormula()` and optional active frame columns.
 */
export function analyzeFormulaTemplate(
  tagKind: "expr" | "where",
  segments: TemplateSegments,
  columns: readonly FormulaColumnInfo[],
  tagStart?: number,
  joinSides?: JoinFormulaSides,
): FormulaDiagnostic[] {
  const diags: FormulaDiagnostic[] = [];
  const joined = segments.strings.join("${…}");
  let tree: Formula;
  try {
    tree = parseFormula(segments.strings);
  } catch (err) {
    if (err instanceof ChdfError) {
      const m = /at character (\d+)/.exec(err.message);
      const offset = m ? Math.max(0, Number(m[1]) - 1) : 0;
      const start = mapFormulaOffsetToSource(segments, offset);
      const detail = err.suggestion ? `${err.message} ${err.suggestion}` : err.message;
      let length = 1;
      let replacement: FormulaDiagnostic["replacement"];
      if (/uses '==' instead of '='/.test(err.message)) {
        // Point at both `=` characters when `==` appears around `offset`.
        const eqIdx = joined.slice(Math.max(0, offset - 1), offset + 2).indexOf("==");
        const eqOffset = eqIdx >= 0 ? Math.max(0, offset - 1) + eqIdx : offset;
        const eqStart = mapFormulaOffsetToSource(segments, eqOffset);
        length = 2;
        replacement = { title: "Replace '==' with '='", newText: "=", spanStart: eqStart, spanLength: 2 };
        diags.push({ code: CHDF_DIAG_FORMULA_SYNTAX, message: detail, start: eqStart, length, replacement });
        return diags;
      }
      if (/uses '<>' instead of '!='/.test(err.message)) {
        const neIdx = joined.slice(Math.max(0, offset - 1), offset + 2).indexOf("<>");
        const neOffset = neIdx >= 0 ? Math.max(0, offset - 1) + neIdx : offset;
        const neStart = mapFormulaOffsetToSource(segments, neOffset);
        length = 2;
        replacement = { title: "Replace '<>' with '!='", newText: "!=", spanStart: neStart, spanLength: 2 };
        diags.push({ code: CHDF_DIAG_FORMULA_SYNTAX, message: detail, start: neStart, length, replacement });
        return diags;
      }
      diags.push({ code: CHDF_DIAG_FORMULA_SYNTAX, message: detail, start, length, ...(replacement ? { replacement } : {}) });
      return diags;
    }
    return diags;
  }

  const names: { text: string; at: number }[] = [];
  const calls: { name: string; at: number; windowed: boolean }[] = [];
  collectFormulaNodes(tree, names, calls);

  if (tagKind === "where") {
    for (const call of calls) {
      if (REDUCTION_SET.has(call.name) && !call.windowed) {
        diags.push({
          code: CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE,
          message: `Reduction ${call.name}() cannot be used inside where\`...\` (use expr\`...\` inside .agg() instead, or attach .over()/.cum()/.roll() for a window predicate).`,
          start: mapFormulaOffsetToSource(segments, call.at),
          length: call.name.length,
          ...(tagStart !== undefined
            ? { replacement: { title: "Convert where`...` to expr`...`", newText: "expr", spanStart: tagStart, spanLength: 5 } }
            : {}),
        });
      }
    }
  }

  if (joinSides) {
    const leftSet = new Set(joinSides.leftColumns.map((c) => c.name));
    const rightSet = new Set(joinSides.rightColumns.map((c) => c.name));
    for (const ref of names) {
      const start = mapFormulaOffsetToSource(segments, ref.at);
      const inLeft = leftSet.has(ref.text);
      const inRight = rightSet.has(ref.text);
      const fixText =
        inLeft && !inRight
          ? `\${${joinSides.leftParam}.${ref.text}}`
          : inRight && !inLeft
            ? `\${${joinSides.rightParam}.${ref.text}}`
            : undefined;
      diags.push({
        code: CHDF_DIAG_FORMULA_UNKNOWN_COLUMN,
        message: `Column ${JSON.stringify(ref.text)} in join condition formula does not specify left or right side. Interpolate the column from its side: \${${joinSides.leftParam}.${ref.text}} or \${${joinSides.rightParam}.${ref.text}}.`,
        start,
        length: ref.text.length,
        ...(fixText
          ? { replacement: { title: `Interpolate as '${fixText}'`, newText: fixText, spanStart: start, spanLength: ref.text.length } }
          : {}),
      });
    }
  } else if (columns.length > 0) {
    const colNames = columns.map((c) => c.name);
    const colSet = new Set(colNames);
    for (const ref of names) {
      if (!colSet.has(ref.text)) {
        const guess = nearest(ref.text, colNames);
        const preview = colNames.length <= 8 ? colNames.join(", ") : `${colNames.slice(0, 8).join(", ")}, …`;
        const start = mapFormulaOffsetToSource(segments, ref.at);
        diags.push({
          code: CHDF_DIAG_FORMULA_UNKNOWN_COLUMN,
          message: `Unknown column ${JSON.stringify(ref.text)} in ${tagKind}\`...\`. ${guess ? `Did you mean ${JSON.stringify(guess)}? ` : ""}Available columns: ${preview}.`,
          start,
          length: ref.text.length,
          ...(guess
            ? { replacement: { title: `Replace '${ref.text}' with '${guess}'`, newText: guess, spanStart: start, spanLength: ref.text.length } }
            : {}),
        });
      }
    }
  }

  return diags;
}

/** Extract column names, simplified ClickHouse types, and TS symbols from a `RowOf<S>` type. */
function columnsFromRowType(checker: ts.TypeChecker, rowType: ts.Type, loc: ts.Node): FormulaColumnInfo[] {
  // Reject open index signatures (`DynamicSchema` / `any`) that would give false-positive unknown column errors.
  if (rowType.getStringIndexType()) return [];
  const props = rowType.getProperties();
  if (!props.length) return [];
  const out: FormulaColumnInfo[] = [];
  for (const sym of props) {
    if (sym.name.startsWith("__") || sym.name === "then") continue;
    const t = checker.getTypeOfSymbolAtLocation(sym, loc);
    if (!t.getProperty("eq") || !t.getProperty("isNull")) continue;
    const innerProps = t.getProperties();
    const dtypeSym = innerProps.find((p) => p.name.includes("dtypeTag"));
    const nullSym = innerProps.find((p) => p.name.includes("nullTag"));
    let typeText = "Expr";
    if (dtypeSym) {
      const dtStr = cleanChdfTypeAtoms(checker.typeToString(checker.getTypeOfSymbolAtLocation(dtypeSym, loc)));
      const isNull = nullSym && checker.typeToString(checker.getTypeOfSymbolAtLocation(nullSym, loc)) === "true";
      typeText = isNull ? `Nullable(${dtStr})` : dtStr;
    }
    out.push({ name: sym.name, typeText, symbol: sym });
  }
  return out;
}

/** Extract column schema from a `Frame` / `LocalFrame` / `CatalogTable` / `SemanticTable` TS type. */
function columnsFromFrameType(checker: ts.TypeChecker, frameType: ts.Type, loc: ts.Node): FormulaColumnInfo[] {
  const cProp = frameType.getProperty("c");
  if (cProp) {
    const cType = checker.getTypeOfSymbolAtLocation(cProp, loc);
    return columnsFromRowType(checker, cType, loc);
  }
  const frameProp = frameType.getProperty("frame");
  if (frameProp) {
    const inner = checker.getTypeOfSymbolAtLocation(frameProp, loc);
    const innerC = inner.getProperty("c");
    if (innerC) {
      return columnsFromRowType(checker, checker.getTypeOfSymbolAtLocation(innerC, loc), loc);
    }
  }
  return [];
}

/** Extract column names, simplified ClickHouse types, and TS symbols from a `Schema` (`{ [col]: ColType<T, N> }`) type. */
function columnsFromSchemaType(checker: ts.TypeChecker, schemaType: ts.Type, loc: ts.Node): FormulaColumnInfo[] {
  if (schemaType.getStringIndexType()) return [];
  const props = schemaType.getProperties();
  if (!props.length) return [];
  const out: FormulaColumnInfo[] = [];
  for (const sym of props) {
    if (sym.name.startsWith("__") || sym.name === "then") continue;
    const colType = checker.getTypeOfSymbolAtLocation(sym, loc);
    const dtypeSym = colType.getProperty("dtype");
    if (!dtypeSym) continue;
    const nullSym = colType.getProperty("nullable");
    const dtStr = cleanChdfTypeAtoms(checker.typeToString(checker.getTypeOfSymbolAtLocation(dtypeSym, loc)));
    const isNull = nullSym && checker.typeToString(checker.getTypeOfSymbolAtLocation(nullSym, loc)) === "true";
    const typeText = isNull ? `Nullable(${dtStr})` : dtStr;
    out.push({ name: sym.name, typeText, symbol: sym });
  }
  return out;
}

/** True when `type` structurally matches a chdf materialized `Table<S>` or `TableHandle<S>` / `UnopenedTable`. */
function isChdfTableLike(type: ts.Type): boolean {
  const isMaterializedTable = Boolean(
    type.getProperty("numRows") && type.getProperty("columns") && type.getProperty("meta") && type.getProperty("toLocal"),
  );
  const isHandle = Boolean(type.getProperty("open") && type.getProperty("database") && type.getProperty("table"));
  return isMaterializedTable || isHandle;
}

/** Extract column schema from `Frame`, `LocalFrame`, `CatalogTable`, `Table`, `TableHandle`, or `UnopenedTable` TS types. */
function columnsFromHoverType(checker: ts.TypeChecker, type: ts.Type, loc: ts.Node): FormulaColumnInfo[] {
  const direct = columnsFromFrameType(checker, type, loc);
  if (direct.length) return direct;
  if (!isChdfTableLike(type)) return [];

  const openProp = type.getProperty("open");
  if (openProp) {
    const openType = checker.getTypeOfSymbolAtLocation(openProp, loc);
    for (const sig of openType.getCallSignatures()) {
      const ret = sig.getReturnType();
      const promiseArgs = checker.getTypeArguments(ret as ts.TypeReference);
      if (promiseArgs.length > 0 && promiseArgs[0]) {
        const openedCols = columnsFromFrameType(checker, promiseArgs[0], loc);
        if (openedCols.length) return openedCols;
      }
    }
  }

  const typeArgs = checker.getTypeArguments(type as ts.TypeReference);
  if (typeArgs.length > 0 && typeArgs[0]) {
    const schemaCols = columnsFromSchemaType(checker, typeArgs[0], loc);
    if (schemaCols.length) return schemaCols;
  }
  return [];
}

function extractStringLiteralUnion(t: ts.Type): string[] {
  const out: string[] = [];
  const visit = (cur: ts.Type): void => {
    if (cur.isStringLiteral()) {
      out.push(cur.value);
    } else if (cur.isUnion()) {
      for (const m of cur.types) visit(m);
    }
  };
  visit(t);
  return [...new Set(out)];
}

function extractArrayLiteralElements(checker: ts.TypeChecker, arrType: ts.Type): string[] {
  const idx = arrType.getNumberIndexType();
  if (idx) return extractStringLiteralUnion(idx);
  const args = checker.getTypeArguments(arrType as ts.TypeReference);
  if (args.length > 0 && args[0]) return extractStringLiteralUnion(args[0]);
  return [];
}

function semanticTableInfoFromType(
  checker: ts.TypeChecker,
  tableType: ts.Type,
  loc: ts.Node,
): Extract<SemanticHoverInfo, { readonly kind: "table" }> | undefined {
  const frameProp = tableType.getProperty("frame");
  if (!frameProp) return undefined;
  const columns = columnsFromFrameType(checker, checker.getTypeOfSymbolAtLocation(frameProp, loc), loc);
  const measuresProp = tableType.getProperty("measures");
  const dimensionsProp = tableType.getProperty("dimensions");
  const measures = measuresProp ? extractArrayLiteralElements(checker, checker.getTypeOfSymbolAtLocation(measuresProp, loc)) : [];
  const dimensions = dimensionsProp ? extractArrayLiteralElements(checker, checker.getTypeOfSymbolAtLocation(dimensionsProp, loc)) : [];
  if (!columns.length && !measures.length && !dimensions.length) return undefined;
  return { kind: "table", columns, measures, dimensions };
}

function semanticModelInfoFromType(
  checker: ts.TypeChecker,
  modelType: ts.Type,
  loc: ts.Node,
): Extract<SemanticHoverInfo, { readonly kind: "model" }> | undefined {
  const dbProp = modelType.getProperty("db");
  if (!dbProp) return undefined;
  const dbType = checker.getTypeOfSymbolAtLocation(dbProp, loc);
  if (dbType.getStringIndexType()) return undefined;
  const tables: { readonly name: string; readonly columns: number; readonly measures: number; readonly dimensions: number }[] = [];
  for (const dbSym of dbType.getProperties()) {
    if (dbSym.name.startsWith("__")) continue;
    const nsType = checker.getTypeOfSymbolAtLocation(dbSym, loc);
    if (nsType.getStringIndexType()) continue;
    for (const tblSym of nsType.getProperties()) {
      if (tblSym.name.startsWith("__")) continue;
      const tblType = checker.getTypeOfSymbolAtLocation(tblSym, loc);
      const info = semanticTableInfoFromType(checker, tblType, loc);
      if (info) {
        tables.push({
          name: `${dbSym.name}.${tblSym.name}`,
          columns: info.columns.length,
          measures: info.measures.length,
          dimensions: info.dimensions.length,
        });
      }
    }
  }
  return tables.length ? { kind: "model", tables } : undefined;
}

/** Extract `RowOf<S>` from a method's callback parameter signature (handles `Grouped.agg`, `Resampled.agg`, etc.). */
function columnsFromMethodCallbackParam(
  checker: ts.TypeChecker,
  call: ts.CallExpression,
): FormulaColumnInfo[] {
  const calleeType = checker.getTypeAtLocation(call.expression);
  for (const sig of calleeType.getCallSignatures()) {
    const firstParam = sig.parameters[0];
    if (!firstParam) continue;
    const paramType = checker.getTypeOfSymbolAtLocation(firstParam, call);
    const candidates: ts.Type[] = paramType.isUnion() ? paramType.types : [paramType];
    for (const member of candidates) {
      for (const cbSig of member.getCallSignatures()) {
        const cbParam = cbSig.parameters[0];
        if (!cbParam) continue;
        const rowType = checker.getTypeOfSymbolAtLocation(cbParam, call);
        const cols = columnsFromRowType(checker, rowType, call);
        if (cols.length) return cols;
      }
    }
  }
  return [];
}

/** Extract active formula context (columns or 2-arg join sides) from enclosing chdf callbacks or Frame verbs. */
function extractActiveFormulaContext(
  tsLib: typeof ts,
  checker: ts.TypeChecker,
  node: ts.Node,
): ActiveFormulaContext {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (tsLib.isArrowFunction(cur) || tsLib.isFunctionExpression(cur)) {
      if (cur.parameters.length === 1) {
        const pType = checker.getTypeAtLocation(cur.parameters[0]!);
        const cols = columnsFromRowType(checker, pType, cur);
        if (cols.length) return { columns: cols };
      } else if (cur.parameters.length === 2) {
        // In 2-arg join `where: (l, r) => where\`...\``, bare column names are forbidden (src/formula.ts:25,308):
        // callers must interpolate `${l.col}` / `${r.col}`.
        const p0 = cur.parameters[0]!;
        const p1 = cur.parameters[1]!;
        const leftCols = columnsFromRowType(checker, checker.getTypeAtLocation(p0), cur);
        const rightCols = columnsFromRowType(checker, checker.getTypeAtLocation(p1), cur);
        if (leftCols.length || rightCols.length) {
          const leftParam = tsLib.isIdentifier(p0.name) ? p0.name.text : "l";
          const rightParam = tsLib.isIdentifier(p1.name) ? p1.name.text : "r";
          return {
            columns: [],
            joinSides: { leftParam, rightParam, leftColumns: leftCols, rightColumns: rightCols },
          };
        }
      }
    }
    if (tsLib.isCallExpression(cur) && tsLib.isPropertyAccessExpression(cur.expression)) {
      const methodName = cur.expression.name.text;
      if (FRAME_VERB_METHODS.has(methodName)) {
        const recvType = checker.getTypeAtLocation(cur.expression.expression);
        const direct = columnsFromFrameType(checker, recvType, cur);
        if (direct.length) return { columns: direct };
        // Handles `Grouped.agg({ ... })`, `Resampled.agg({ ... })`, etc. where receiver has no `.c` property.
        const viaSig = columnsFromMethodCallbackParam(checker, cur);
        if (viaSig.length) return { columns: viaSig };
        // Fallback: walk chained call receivers (e.g. `trades.groupBy("sym").withTotals().agg(...)` -> `trades`).
        let chainExpr: ts.Expression = cur.expression.expression;
        while (tsLib.isCallExpression(chainExpr) && tsLib.isPropertyAccessExpression(chainExpr.expression)) {
          chainExpr = chainExpr.expression.expression;
          const parentRecv = checker.getTypeAtLocation(chainExpr);
          const parentCols = columnsFromFrameType(checker, parentRecv, cur);
          if (parentCols.length) return { columns: parentCols };
        }
      }
    }
    cur = cur.parent;
  }
  return { columns: [] };
}

/** Extract active columns from enclosing 1-arg chdf callbacks, Frame/LocalFrame verbs, or Grouped/Resampled `.agg()`. */
function extractActiveColumns(
  tsLib: typeof ts,
  checker: ts.TypeChecker,
  node: ts.Node,
): FormulaColumnInfo[] {
  return [...extractActiveFormulaContext(tsLib, checker, node).columns];
}

/** Build completion items for cursor inside an `expr` or `where` tagged template literal. */
export function getFormulaCompletions(
  tsLib: typeof ts,
  tagKind: "expr" | "where",
  columns: readonly FormulaColumnInfo[],
  replacementSpan?: ts.TextSpan,
): ts.CompletionEntry[] {
  const entries: ts.CompletionEntry[] = [];
  for (const col of columns) {
    entries.push({
      name: col.name,
      kind: tsLib.ScriptElementKind.memberVariableElement,
      sortText: `0_${col.name}`,
      ...(replacementSpan ? { replacementSpan } : {}),
    });
  }
  for (const b of FORMULA_BUILTIN_NAMES) {
    entries.push({
      name: b,
      kind: tsLib.ScriptElementKind.functionElement,
      sortText: `1_${b}`,
      ...(replacementSpan ? { replacementSpan } : {}),
    });
  }
  for (const h of FORMULA_HELPERS) {
    entries.push({
      name: h,
      kind: tsLib.ScriptElementKind.functionElement,
      sortText: `1_${h}`,
      ...(replacementSpan ? { replacementSpan } : {}),
    });
  }
  // Windowed reductions (e.g. `rowNumber(desc(score)).over(sym) <= 3`, `sum(price).over(sym) > 100`)
  // are valid inside both `expr` and `where` templates (spec/expr.ebnf, decision 0187).
  void tagKind;
  for (const r of REDUCTIONS) {
    entries.push({
      name: r,
      kind: tsLib.ScriptElementKind.functionElement,
      sortText: `2_${r}`,
      ...(replacementSpan ? { replacementSpan } : {}),
    });
  }
  for (const kw of FORMULA_KEYWORDS) {
    entries.push({
      name: kw,
      kind: tsLib.ScriptElementKind.keyword,
      sortText: `3_${kw}`,
      ...(replacementSpan ? { replacementSpan } : {}),
    });
  }
  return entries;
}

// ---- Reloading project-relative catalog snapshot cache ----------------------

interface CatalogFunctions {
  readonly scalar: readonly string[];
  readonly aggregate: readonly string[];
}

interface CatalogColumnMeta {
  readonly table: string;
  readonly typeText: string;
  readonly comment?: string;
  readonly domainPreview?: string;
}

interface LoadedCatalog {
  readonly functions: CatalogFunctions | null;
  readonly columnMeta: ReadonlyMap<string, readonly CatalogColumnMeta[]>;
  readonly tableColumns: ReadonlyMap<string, ReadonlySet<string>>;
}

class CatalogCache {
  readonly #explicitPath: string | undefined;
  readonly #projectRoot: string;
  #resolvedPath: string | undefined;
  #mtimeMs = -1;
  #loaded: LoadedCatalog = { functions: null, columnMeta: new Map(), tableColumns: new Map() };

  constructor(explicitPath: string | undefined, projectRoot: string) {
    this.#explicitPath = explicitPath;
    this.#projectRoot = projectRoot;
  }

  #resolveTarget(): string | undefined {
    if (this.#explicitPath) {
      return isAbsolute(this.#explicitPath) ? this.#explicitPath : resolve(this.#projectRoot, this.#explicitPath);
    }
    const candidate = resolve(this.#projectRoot, "catalog.json");
    return existsSync(candidate) ? candidate : undefined;
  }

  get(): LoadedCatalog {
    const target = this.#resolveTarget();
    if (!target) {
      this.#resolvedPath = undefined;
      this.#mtimeMs = -1;
      this.#loaded = { functions: null, columnMeta: new Map(), tableColumns: new Map() };
      return this.#loaded;
    }
    try {
      const st = statSync(target);
      if (target === this.#resolvedPath && st.mtimeMs === this.#mtimeMs) {
        return this.#loaded;
      }
      const parsed = JSON.parse(readFileSync(target, "utf8")) as Partial<CatalogSnapshot>;
      const functions: CatalogFunctions | null =
        parsed.functions && Array.isArray(parsed.functions.scalar) && Array.isArray(parsed.functions.aggregate)
          ? { scalar: parsed.functions.scalar, aggregate: parsed.functions.aggregate }
          : null;
      const columnMeta = new Map<string, CatalogColumnMeta[]>();
      const tableColumns = new Map<string, Set<string>>();
      if (Array.isArray(parsed.tables)) {
        for (const tbl of parsed.tables) {
          if (!tbl || !Array.isArray(tbl.columns)) continue;
          const tblName = `${tbl.database}.${tbl.table}`;
          const colSet = new Set<string>();
          for (const col of tbl.columns) {
            if (!col || typeof col.name !== "string") continue;
            colSet.add(col.name);
            const rawVals = col.domain?.list?.values as readonly { readonly value: unknown }[] | undefined;
            const listVals = rawVals?.slice(0, 6).map((v) => v.value);
            const domainPreview = listVals && listVals.length
              ? `Values: ${listVals.map((v) => JSON.stringify(v)).join(", ")}${(rawVals?.length ?? 0) > 6 ? ", …" : ""}`
              : undefined;
            const meta: CatalogColumnMeta = {
              table: tblName,
              typeText: col.typeText,
              ...(col.comment ? { comment: col.comment } : {}),
              ...(domainPreview ? { domainPreview } : {}),
            };
            const arr = columnMeta.get(col.name) ?? [];
            arr.push(meta);
            columnMeta.set(col.name, arr);
          }
          tableColumns.set(tblName, colSet);
        }
      }
      this.#resolvedPath = target;
      this.#mtimeMs = st.mtimeMs;
      this.#loaded = { functions, columnMeta, tableColumns };
    } catch {
      // Missing or malformed catalog.json: fall back cleanly to built-in curated list.
    }
    return this.#loaded;
  }
}

/** Build `fn.*` / `aggFn.*` completion entries from curated docs plus optional pulled catalog functions. */
export function getFnCompletions(
  tsLib: typeof ts,
  kind: "scalar" | "aggregate",
  catalogFns?: CatalogFunctions | null,
): ts.CompletionEntry[] {
  const docs = kind === "scalar" ? KNOWN_SCALAR_FN_DOCS : KNOWN_AGG_FN_DOCS;
  const seen = new Set<string>();
  const out: ts.CompletionEntry[] = [];
  for (const name of Object.keys(docs)) {
    seen.add(name);
    out.push({
      name,
      kind: tsLib.ScriptElementKind.functionElement,
      sortText: `0_${name}`,
    });
  }
  const extra = catalogFns ? (kind === "scalar" ? catalogFns.scalar : catalogFns.aggregate) : [];
  for (const name of extra) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      kind: tsLib.ScriptElementKind.functionElement,
      sortText: `1_${name}`,
    });
  }
  return out;
}

// ---- AST position & formula token helpers -----------------------------------

function findNodeAtPosition(tsLib: typeof ts, root: ts.SourceFile, position: number): ts.Node | undefined {
  let match: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (position < node.getFullStart() || position > node.getEnd()) return;
    match = node;
    tsLib.forEachChild(node, visit);
  };
  visit(root);
  return match;
}

function findEnclosingFormulaTemplate(
  tsLib: typeof ts,
  node: ts.Node | undefined,
  position: number,
  checker?: ts.TypeChecker,
): { readonly tagged: ts.TaggedTemplateExpression; readonly tagKind: "expr" | "where" } | null {
  let cur = node;
  while (cur) {
    if (tsLib.isTaggedTemplateExpression(cur)) {
      const tagKind = templateTagKind(tsLib, cur, checker);
      if (tagKind && position > cur.template.getStart() && position < cur.template.getEnd()) {
        return { tagged: cur, tagKind };
      }
    }
    cur = cur.parent;
  }
  return null;
}

/** Extract the identifier or dotted token (`price`, `str.lower`, `sum`) enclosing `position` inside a formula template. */
function tokenAtFormulaPosition(
  sfText: string,
  templateStart: number,
  templateEnd: number,
  position: number,
): { readonly text: string; readonly start: number; readonly length: number } | null {
  const minPos = templateStart + 1;
  const maxPos = templateEnd - 1;
  if (position < minPos || position > maxPos) return null;
  const isIdentChar = (ch: string | undefined): boolean => Boolean(ch && /[A-Za-z0-9_.]/.test(ch));
  let start = position;
  if (!isIdentChar(sfText[start]) && start > minPos && isIdentChar(sfText[start - 1])) start--;
  if (!isIdentChar(sfText[start])) return null;
  while (start > minPos && isIdentChar(sfText[start - 1])) start--;
  let end = start;
  while (end < maxPos && isIdentChar(sfText[end])) end++;
  const text = sfText.slice(start, end);
  if (!text || /^\d/.test(text)) return null;
  return { text, start, length: end - start };
}

/** Emit 2020 semantic classification triples (`[start, length, encoded]`) for one formula template segment. */
function collectFormulaSemanticTokens(
  segments: TemplateSegments,
  colNames: ReadonlySet<string>,
  spanStart: number,
  spanEnd: number,
  out: number[],
): void {
  for (let s = 0; s < segments.strings.length; s++) {
    const text = segments.strings[s]!;
    const base = segments.segmentStarts[s]!;
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      // Skip single-quoted string literals (`''` escapes `'`).
      if (ch === "'") {
        i++;
        while (i < text.length) {
          if (text[i] === "'" && text[i + 1] === "'") i += 2;
          else if (text[i] === "'" ) {
            i++;
            break;
          } else i++;
        }
        continue;
      }
      // Double-quoted column identifiers (`""` escapes `"`).
      if (ch === '"') {
        const start = i;
        i++;
        while (i < text.length) {
          if (text[i] === '"' && text[i + 1] === '"') i += 2;
          else if (text[i] === '"') {
            i++;
            break;
          } else i++;
        }
        const absStart = base + start;
        const absEnd = base + i;
        if (absEnd >= spanStart && absStart <= spanEnd) {
          out.push(absStart, i - start, SEM_TOKEN_COLUMN);
        }
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        while (i < text.length && /[A-Za-z0-9_.]/.test(text[i]!)) i++;
        const word = text.slice(start, i);
        const absStart = base + start;
        const absEnd = base + i;
        if (absEnd < spanStart || absStart > spanEnd) continue;

        const followedByParen = /^\s*\(/.test(text.slice(i));
        const followedByColon = /^\s*:/.test(text.slice(i));
        const precededByDot = /\.\s*$/.test(text.slice(0, start));
        if (precededByDot && FORMULA_SCOPE_METHODS.has(word) && followedByParen) {
          out.push(absStart, word.length, SEM_TOKEN_FUNCTION);
        } else if (word.includes(".") && (BUILTIN_SET.has(word) || FORMULA_HELPER_SET.has(word) || /^fn\.[A-Za-z_][A-Za-z0-9_]*$/.test(word))) {
          const dot = word.indexOf(".");
          out.push(absStart, dot, SEM_TOKEN_NAMESPACE);
          out.push(absStart + dot + 1, word.length - dot - 1, SEM_TOKEN_FUNCTION);
        } else if (followedByColon && !FORMULA_STRICT_KEYWORD_SET.has(word)) {
          out.push(absStart, word.length, SEM_TOKEN_KEYWORD);
        } else if (
          (BUILTIN_SET.has(word) || REDUCTION_SET.has(word) || FORMULA_HELPER_SET.has(word)) &&
          (followedByParen || !colNames.has(word))
        ) {
          out.push(absStart, word.length, SEM_TOKEN_FUNCTION);
        } else if (FORMULA_STRICT_KEYWORD_SET.has(word) || (FORMULA_CONTEXT_KEYWORD_SET.has(word) && !colNames.has(word))) {
          out.push(absStart, word.length, SEM_TOKEN_KEYWORD);
        } else if (colNames.size === 0 || colNames.has(word)) {
          out.push(absStart, word.length, SEM_TOKEN_COLUMN);
        }
        continue;
      }
      i++;
    }
  }
}

function detectFnNamespaceAccess(
  tsLib: typeof ts,
  checker: ts.TypeChecker,
  node: ts.Node | undefined,
): "scalar" | "aggregate" | null {
  let cur = node;
  while (cur) {
    if (tsLib.isPropertyAccessExpression(cur)) {
      const recvType = checker.typeToString(checker.getTypeAtLocation(cur.expression));
      if (recvType.includes("FnNamespace") || (tsLib.isIdentifier(cur.expression) && cur.expression.text === "fn")) {
        return recvType.includes("AggFnNamespace") ? "aggregate" : "scalar";
      }
      if (recvType.includes("AggFnNamespace") || (tsLib.isIdentifier(cur.expression) && cur.expression.text === "aggFn")) {
        return "aggregate";
      }
    }
    cur = cur.parent;
  }
  return null;
}

function formatSingleMeta(meta: CatalogColumnMeta): string | undefined {
  const parts: string[] = [];
  if (meta.comment) parts.push(meta.comment);
  if (meta.domainPreview) parts.push(meta.domainPreview);
  return parts.length ? parts.join(" · ") : undefined;
}

function formatCatalogColumnNote(
  colName: string,
  catalog: LoadedCatalog,
  activeColumns?: readonly FormulaColumnInfo[],
): string | undefined {
  const hits = catalog.columnMeta.get(colName);
  if (!hits || !hits.length) return undefined;
  if (hits.length === 1) return formatSingleMeta(hits[0]!);

  let candidates: readonly CatalogColumnMeta[] = hits;
  if (activeColumns && activeColumns.length > 1 && catalog.tableColumns.size > 0) {
    const activeNames = activeColumns.map((c) => c.name);
    const exactSupersets = hits.filter((h) => {
      const tblCols = catalog.tableColumns.get(h.table);
      return tblCols !== undefined && activeNames.every((n) => tblCols.has(n));
    });
    if (exactSupersets.length === 1) {
      const only = exactSupersets[0]!;
      const text = formatSingleMeta(only);
      return text ? `\`${only.table}\`: ${text}` : undefined;
    }
    if (exactSupersets.length > 1) {
      candidates = exactSupersets;
    } else {
      let bestOverlap = 1;
      let bestHits: CatalogColumnMeta[] = [];
      for (const h of hits) {
        const tblCols = catalog.tableColumns.get(h.table);
        if (!tblCols) continue;
        let overlap = 0;
        for (const n of activeNames) if (tblCols.has(n)) overlap++;
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestHits = [h];
        } else if (overlap === bestOverlap && overlap > 1) {
          bestHits.push(h);
        }
      }
      if (bestHits.length === 1) {
        const only = bestHits[0]!;
        const text = formatSingleMeta(only);
        return text ? `\`${only.table}\`: ${text}` : undefined;
      }
      if (bestHits.length > 1) candidates = bestHits;
    }
  }

  const annotated = candidates
    .map((h) => ({ table: h.table, text: formatSingleMeta(h) }))
    .filter((entry): entry is { readonly table: string; readonly text: string } => Boolean(entry.text));
  if (!annotated.length) return undefined;
  if (annotated.length === 1) {
    return `\`${annotated[0]!.table}\`: ${annotated[0]!.text}`;
  }
  const shown = annotated.slice(0, 5).map((a) => `- \`${a.table}\`: ${a.text}`);
  if (annotated.length > 5) shown.push(`- … +${annotated.length - 5} more`);
  return `Catalog matches (${annotated.length} tables):\n${shown.join("\n")}`;
}

/**
 * Wrap any TypeScript `LanguageService` with chdf's schema-card hovers, `expr`/`where` completions,
 * hover docs, Go-to-Definition, `Cmd+.` Quick Fixes, 2020 semantic tokens, opt-in inlay hints,
 * and reloading `catalog.json`-backed `fn.*`/`aggFn.*` IntelliSense.
 */
export function createChdfLanguageServiceProxy(
  tsLib: typeof ts,
  ls: ts.LanguageService,
  config: ChdfPluginConfig = {},
  projectRoot?: string,
): ts.LanguageService {
  const catalogCache = new CatalogCache(config.catalog, config.projectRoot ?? projectRoot ?? process.cwd());
  const proxy: ts.LanguageService = Object.create(null);
  for (const k of Object.keys(ls) as (keyof ts.LanguageService)[]) {
    const fnVal = ls[k];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (proxy as any)[k] = typeof fnVal === "function" ? (...args: unknown[]) => (fnVal as (...a: unknown[]) => unknown).apply(ls, args) : fnVal;
  }

  // 1. Simplified QuickInfo hovers + Frame/Semantic schema cards + formula token hovers
  proxy.getQuickInfoAtPosition = (fileName, position) => {
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();

    if (sf && checker) {
      const hit = findNodeAtPosition(tsLib, sf, position);
      const formulaCtx = findEnclosingFormulaTemplate(tsLib, hit, position, checker);
      if (formulaCtx) {
        const tok = tokenAtFormulaPosition(sf.text, formulaCtx.tagged.template.getStart(), formulaCtx.tagged.template.getEnd(), position);
        if (tok) {
          const cols = extractActiveColumns(tsLib, checker, formulaCtx.tagged);
          const col = cols.find((c) => c.name === tok.text);
          if (col) {
            const catNote = formatCatalogColumnNote(col.name, catalogCache.get(), cols);
            const docText = catNote
              ? `Column of active frame (${col.typeText}).\n\n${catNote}`
              : `Column of active frame (${col.typeText}).`;
            return {
              kind: tsLib.ScriptElementKind.memberVariableElement,
              kindModifiers: "",
              textSpan: { start: tok.start, length: tok.length },
              displayParts: [{ text: `(column) ${col.name}: ${col.typeText}`, kind: "text" }],
              documentation: [{ text: docText, kind: "text" }],
            };
          }
          const guideHit = lookupDoc(tok.text)[0];
          if (guideHit) {
            return {
              kind: tsLib.ScriptElementKind.functionElement,
              kindModifiers: "",
              textSpan: { start: tok.start, length: tok.length },
              displayParts: [{ text: guideHit.signature, kind: "text" }],
              documentation: [
                {
                  text: guideHit.example ? `${guideHit.summary}\n\nExample: \`${guideHit.example}\`` : guideHit.summary,
                  kind: "text",
                },
              ],
            };
          }
        }
      }
    }

    const prior = ls.getQuickInfoAtPosition(fileName, position);
    if (!prior || config.disableHoverSimplification) return prior;
    const rawDisplay = (prior.displayParts ?? []).map((p) => p.text).join("");
    const existingDocs = (prior.documentation ?? []).map((p) => p.text).join("");
    const rawHovered = sf ? sf.text.slice(prior.textSpan.start, prior.textSpan.start + prior.textSpan.length) : "";
    let hovered = rawHovered;
    if (sf && rawHovered && !rawHovered.includes(".")) {
      const before = sf.text.slice(Math.max(0, prior.textSpan.start - 24), prior.textSpan.start);
      const pref = /\b(str|dt|arr|bytes|ts|exact|qf|macro|futures|otel|analytics|genai|ops|law|t)\.\s*$/.exec(before);
      if (pref) hovered = `${pref[1]}.${rawHovered}`;
    }

    let frameColumns: readonly FormulaColumnInfo[] | undefined;
    let semanticInfo: SemanticHoverInfo | undefined;
    if (sf && checker) {
      const hit = findNodeAtPosition(tsLib, sf, position);
      if (hit) {
        if (/\bSemanticModel</.test(rawDisplay)) {
          semanticInfo = semanticModelInfoFromType(checker, checker.getTypeAtLocation(hit), hit);
        } else if (/\bSemanticTable</.test(rawDisplay)) {
          semanticInfo = semanticTableInfoFromType(checker, checker.getTypeAtLocation(hit), hit);
        } else if (/\b(?:Frame|LocalFrame|CatalogTable|TableHandle|UnopenedTable|Table)(?:<|\b)/.test(rawDisplay)) {
          const cols = columnsFromHoverType(checker, checker.getTypeAtLocation(hit), hit);
          if (cols.length) frameColumns = cols;
        }
      }
    }

    const simplified = simplifyChdfQuickInfo(rawDisplay, hovered, existingDocs, frameColumns, semanticInfo);
    if (!simplified) return prior;
    return {
      ...prior,
      displayParts: [{ text: simplified.display, kind: "text" }],
      ...(simplified.docs ? { documentation: [{ text: simplified.docs, kind: "text" }] } : {}),
    };
  };

  // 2. Completions inside `expr`/`where` and on `fn.`/`aggFn.`
  proxy.getCompletionsAtPosition = (fileName, position, options, formattingSettings) => {
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();

    if (sf && checker) {
      const hit = findNodeAtPosition(tsLib, sf, position);
      const formulaCtx = findEnclosingFormulaTemplate(tsLib, hit, position, checker);
      if (formulaCtx) {
        const tplStart = formulaCtx.tagged.template.getStart() + 1;
        const beforeCursor = sf.text.slice(tplStart, position);
        const dotScopeMatch = /\)\s*\.\s*([A-Za-z0-9_]*)$/.exec(beforeCursor);
        if (dotScopeMatch) {
          const partial = dotScopeMatch[1] ?? "";
          const scopeSpan: ts.TextSpan = { start: position - partial.length, length: partial.length };
          const scopes = ["over", "cum", "roll", "where", "distinct"];
          return {
            isGlobalCompletion: false,
            isMemberCompletion: true,
            isNewIdentifierLocation: false,
            entries: scopes.map((name) => ({
              name,
              kind: tsLib.ScriptElementKind.memberFunctionElement,
              sortText: `0_${name}`,
              replacementSpan: scopeSpan,
            })),
          };
        }
        const columns = extractActiveColumns(tsLib, checker, formulaCtx.tagged);
        let start = position;
        while (start > tplStart && /[A-Za-z0-9_.]/.test(sf.text[start - 1] ?? "")) start--;
        const replacementSpan: ts.TextSpan = { start, length: position - start };
        return {
          isGlobalCompletion: false,
          isMemberCompletion: false,
          isNewIdentifierLocation: false,
          entries: getFormulaCompletions(tsLib, formulaCtx.tagKind, columns, replacementSpan),
        };
      }

      const fnKind = detectFnNamespaceAccess(tsLib, checker, hit);
      if (fnKind) {
        const prior = ls.getCompletionsAtPosition(fileName, position, options, formattingSettings);
        const existing = new Set((prior?.entries ?? []).map((e) => e.name));
        const extra = getFnCompletions(tsLib, fnKind, catalogCache.get().functions).filter((e) => !existing.has(e.name));
        return {
          isGlobalCompletion: false,
          isMemberCompletion: true,
          isNewIdentifierLocation: false,
          entries: [...(prior?.entries ?? []), ...extra],
        };
      }
    }

    return ls.getCompletionsAtPosition(fileName, position, options, formattingSettings);
  };

  // 3. Completion entry details for formula items & `fn.*`/`aggFn.*`
  proxy.getCompletionEntryDetails = (fileName, position, entryName, formatOptions, source, preferences, data) => {
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (sf && checker) {
      const hit = findNodeAtPosition(tsLib, sf, position);
      const formulaCtx = findEnclosingFormulaTemplate(tsLib, hit, position, checker);
      if (formulaCtx) {
        const cols = extractActiveColumns(tsLib, checker, formulaCtx.tagged);
        const col = cols.find((c) => c.name === entryName);
        if (col) {
          const catNote = formatCatalogColumnNote(col.name, catalogCache.get(), cols);
          const docText = catNote
            ? `Column of active frame (${col.typeText}).\n\n${catNote}`
            : `Column of active frame (${col.typeText}).`;
          return {
            name: col.name,
            kind: tsLib.ScriptElementKind.memberVariableElement,
            kindModifiers: "",
            displayParts: [{ text: `${col.name}: ${col.typeText}`, kind: "text" }],
            documentation: [{ text: docText, kind: "text" }],
          };
        }
        const doc = lookupDoc(entryName)[0];
        if (doc) {
          return {
            name: entryName,
            kind: tsLib.ScriptElementKind.functionElement,
            kindModifiers: "",
            displayParts: [{ text: doc.signature, kind: "text" }],
            documentation: [{ text: doc.example ? `${doc.summary}\n\nExample: \`${doc.example}\`` : doc.summary, kind: "text" }],
          };
        }
      }
      const fnKind = detectFnNamespaceAccess(tsLib, checker, hit);
      if (fnKind) {
        const docText = fnKind === "scalar" ? KNOWN_SCALAR_FN_DOCS[entryName] : KNOWN_AGG_FN_DOCS[entryName];
        if (docText) {
          return {
            name: entryName,
            kind: tsLib.ScriptElementKind.functionElement,
            kindModifiers: "",
            displayParts: [{ text: `${fnKind === "scalar" ? "fn" : "aggFn"}.${entryName}(...args)`, kind: "text" }],
            documentation: [{ text: `ClickHouse ${fnKind} function: ${docText}`, kind: "text" }],
          };
        }
      }
    }
    return ls.getCompletionEntryDetails(fileName, position, entryName, formatOptions, source, preferences, data);
  };

  // 4. Inline semantic diagnostics for `expr` and `where` templates
  const collectFileFormulaDiags = (sf: ts.SourceFile, checker: ts.TypeChecker): FormulaDiagnostic[] => {
    const out: FormulaDiagnostic[] = [];
    const visit = (node: ts.Node): void => {
      if (tsLib.isTaggedTemplateExpression(node)) {
        const tagKind = templateTagKind(tsLib, node, checker);
        if (tagKind) {
          const segments = extractTemplateSegments(tsLib, node.template);
          const ctx = extractActiveFormulaContext(tsLib, checker, node);
          const whereTagStart =
            tagKind === "where"
              ? tsLib.isIdentifier(node.tag) && node.tag.text === "where"
                ? node.tag.getStart(sf)
                : tsLib.isPropertyAccessExpression(node.tag) && node.tag.name.text === "where"
                  ? node.tag.name.getStart(sf)
                  : undefined
              : undefined;
          out.push(...analyzeFormulaTemplate(tagKind, segments, ctx.columns, whereTagStart, ctx.joinSides));
        }
      }
      tsLib.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  };

  proxy.getSemanticDiagnostics = (fileName) => {
    const prior = ls.getSemanticDiagnostics(fileName);
    if (config.disableFormulaDiagnostics) return prior;
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (!sf || !checker) return prior;

    const added: ts.Diagnostic[] = collectFileFormulaDiags(sf, checker).map((diag) => ({
      file: sf,
      start: diag.start,
      length: diag.length,
      messageText: diag.message,
      category: tsLib.DiagnosticCategory.Error,
      code: diag.code,
      source: "chdf",
    }));
    return added.length ? [...prior, ...added] : prior;
  };

  // 5. `Cmd+.` Quick Fixes for chdf formula diagnostics
  proxy.getCodeFixesAtPosition = (fileName, start, end, errorCodes, formatOptions, preferences) => {
    const prior = ls.getCodeFixesAtPosition(fileName, start, end, errorCodes, formatOptions, preferences);
    const wantsChdf = errorCodes.some(
      (c) => c === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN || c === CHDF_DIAG_FORMULA_SYNTAX || c === CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE,
    );
    if (!wantsChdf) return prior;
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (!sf || !checker) return prior;

    const fixes: ts.CodeFixAction[] = [];
    for (const diag of collectFileFormulaDiags(sf, checker)) {
      if (!diag.replacement) continue;
      const diagEnd = diag.start + diag.length;
      if (diagEnd < start || diag.start > end) continue;
      if (!errorCodes.includes(diag.code)) continue;
      const repStart = diag.replacement.spanStart ?? diag.start;
      const repLen = diag.replacement.spanLength ?? diag.length;
      fixes.push({
        fixName: `chdf-formula-fix-${diag.code}`,
        description: diag.replacement.title,
        changes: [
          {
            fileName,
            textChanges: [{ span: { start: repStart, length: repLen }, newText: diag.replacement.newText }],
          },
        ],
      });
    }
    return fixes.length ? [...fixes, ...prior] : prior;
  };

  // 6. Go-to-Definition on column names inside `expr` / `where`
  const resolveFormulaDefinition = (fileName: string, position: number): { readonly textSpan: ts.TextSpan; readonly definitions: ts.DefinitionInfo[] } | null => {
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (!sf || !checker) return null;
    const hit = findNodeAtPosition(tsLib, sf, position);
    const formulaCtx = findEnclosingFormulaTemplate(tsLib, hit, position, checker);
    if (!formulaCtx) return null;
    const tok = tokenAtFormulaPosition(sf.text, formulaCtx.tagged.template.getStart(), formulaCtx.tagged.template.getEnd(), position);
    if (!tok) return null;
    const cols = extractActiveColumns(tsLib, checker, formulaCtx.tagged);
    const col = cols.find((c) => c.name === tok.text);
    const decls = col?.symbol?.declarations;
    if (!col || !decls || !decls.length) return null;
    const definitions: ts.DefinitionInfo[] = [];
    for (const d of decls) {
      const declSf = d.getSourceFile();
      const nameNode = tsLib.getNameOfDeclaration(d) ?? d;
      const dStart = nameNode.getStart(declSf);
      const dLen = nameNode.getWidth(declSf);
      definitions.push({
        fileName: declSf.fileName,
        textSpan: { start: dStart, length: dLen },
        kind: tsLib.ScriptElementKind.memberVariableElement,
        name: col.name,
        containerKind: tsLib.ScriptElementKind.unknown,
        containerName: "",
      });
    }
    return definitions.length ? { textSpan: { start: tok.start, length: tok.length }, definitions } : null;
  };

  proxy.getDefinitionAtPosition = (fileName, position) => {
    const found = resolveFormulaDefinition(fileName, position);
    if (found) return found.definitions;
    return ls.getDefinitionAtPosition(fileName, position);
  };

  proxy.getDefinitionAndBoundSpan = (fileName, position) => {
    const found = resolveFormulaDefinition(fileName, position);
    if (found) return { textSpan: found.textSpan, definitions: found.definitions };
    return ls.getDefinitionAndBoundSpan(fileName, position);
  };

  // 7. Semantic token highlighting inside `expr` / `where` templates (TS 2020 format)
  proxy.getEncodedSemanticClassifications = (fileName, span, format) => {
    const prior = ls.getEncodedSemanticClassifications(fileName, span, format);
    if (format !== undefined && format !== tsLib.SemanticClassificationFormat.TwentyTwenty) return prior;
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (!sf || !checker) return prior;

    const extra: number[] = [];
    const spanEnd = span.start + span.length;
    const visit = (node: ts.Node): void => {
      if (node.getEnd() < span.start || node.getFullStart() > spanEnd) return;
      if (tsLib.isTaggedTemplateExpression(node)) {
        const tagKind = templateTagKind(tsLib, node, checker);
        if (tagKind) {
          const segments = extractTemplateSegments(tsLib, node.template);
          const cols = new Set(extractActiveColumns(tsLib, checker, node).map((c) => c.name));
          collectFormulaSemanticTokens(segments, cols, span.start, spanEnd, extra);
        }
      }
      tsLib.forEachChild(node, visit);
    };
    visit(sf);
    if (!extra.length) return prior;
    return {
      endOfLineState: prior.endOfLineState,
      spans: [...prior.spans, ...extra],
    };
  };

  // 8. Opt-in schema-diff inlay hints (`inlayHints: true`) on `.assign()`, `.agg()`, `.select()`
  proxy.provideInlayHints = (fileName, span, preferences) => {
    const prior = ls.provideInlayHints(fileName, span, preferences);
    if (!config.inlayHints) return prior;
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (!sf || !checker) return prior;

    const hints: ts.InlayHint[] = [];
    const spanEnd = span.start + span.length;
    const visit = (node: ts.Node): void => {
      if (node.getEnd() < span.start || node.getFullStart() > spanEnd) return;
      if (tsLib.isCallExpression(node) && tsLib.isPropertyAccessExpression(node.expression)) {
        const m = node.expression.name.text;
        if (m === "assign" || m === "agg" || m === "select") {
          const outCols = columnsFromFrameType(checker, checker.getTypeAtLocation(node), node);
          if (outCols.length) {
            let text = "";
            if (m === "assign") {
              const inCols = new Set(columnsFromFrameType(checker, checker.getTypeAtLocation(node.expression.expression), node).map((c) => c.name));
              const added = outCols.filter((c) => !inCols.has(c.name));
              if (added.length) {
                const preview = added.slice(0, 3).map((c) => `+${c.name}: ${c.typeText}`).join(", ");
                text = ` → ${preview}${added.length > 3 ? `, +${added.length - 3} more` : ""}`;
              }
            } else {
              const preview = outCols.slice(0, 3).map((c) => `${c.name}: ${c.typeText}`).join(", ");
              text = ` → { ${preview}${outCols.length > 3 ? `, +${outCols.length - 3} more` : ""} }`;
            }
            if (text) {
              hints.push({
                text,
                position: node.getEnd(),
                kind: tsLib.InlayHintKind.Type,
                whitespaceBefore: true,
              });
            }
          }
        }
      }
      tsLib.forEachChild(node, visit);
    };
    visit(sf);
    return hints.length ? [...prior, ...hints] : prior;
  };

  return proxy;
}

/** Standard TypeScript Server Language Service Plugin factory (`tsconfig.json` `compilerOptions.plugins`). */
export function init(modules: { readonly typescript: typeof ts }): {
  create(info: {
    readonly languageService: ts.LanguageService;
    readonly config?: ChdfPluginConfig;
    readonly project?: { getCurrentDirectory?(): string };
  }): ts.LanguageService;
} {
  return {
    create(info) {
      const projectRoot = info.project?.getCurrentDirectory?.();
      return createChdfLanguageServiceProxy(modules.typescript, info.languageService, info.config ?? {}, projectRoot);
    },
  };
}

export default init;
