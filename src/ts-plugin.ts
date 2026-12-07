// TypeScript Language Service Plugin for chdf (`@chdf/chdf/ts-plugin`, #359, decision 0119).
//
// Configure in tsconfig.json:
//   {
//     "compilerOptions": {
//       "plugins": [{ "name": "@chdf/chdf/ts-plugin", "catalog": "./catalog.json" }]
//     }
//   }
//
// Features:
// 1. Concise QuickInfo hover signatures (collapsing Frame<...>, RowExpr<...>, CatalogTable<...>,
//    generic call parameter lists) enriched with plain-English `chdf/guide` summaries & examples.
// 2. Active-frame column, built-in, reduction, and keyword completions inside `expr`...`` and
//    `where`...`` tagged template literals.
// 3. Inline diagnostics inside `expr`...`` and `where`...`` for formula syntax errors, reductions
//    in `where`, and unknown column names (with `nearest()` suggestions).
// 4. ClickHouse scalar & aggregate function completions + descriptions on `fn.<name>` and `aggFn.<name>`,
//    optionally augmented by a pulled `catalog.json` snapshot.

import { readFileSync } from "node:fs";
import type ts from "ts-floor";
import type { CatalogSnapshot } from "../spec/contracts.ts";
import { ChdfError, nearest } from "./errors.ts";
import { BUILTINS } from "./expr.ts";
import { REDUCTIONS, parseFormula, type Formula } from "./formula.ts";
import { lookupDoc, type FunctionDoc } from "./guide.ts";

export interface ChdfPluginConfig {
  /** Optional path to a `chdf pull` catalog.json snapshot to load full server function lists for `fn.*` / `aggFn.*`. */
  readonly catalog?: string;
  /** Disable hover signature simplification. Default false. */
  readonly disableHoverSimplification?: boolean;
  /** Disable `expr`/`where` formula diagnostics. Default false. */
  readonly disableFormulaDiagnostics?: boolean;
}

export interface FormulaColumnInfo {
  readonly name: string;
  readonly typeText: string;
}

export interface FormulaDiagnostic {
  readonly code: number;
  readonly message: string;
  readonly start: number;
  readonly length: number;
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

const FORMULA_KEYWORDS = ["and", "or", "not", "true", "false"] as const;
const REDUCTION_SET = new Set<string>(REDUCTIONS);
const BUILTIN_NAMES = Object.freeze(Object.keys(BUILTINS));
const FRAME_VERB_METHODS = new Set([
  "filter", "select", "assign", "sortBy", "groupBy", "agg", "resample", "join", "leftJoin", "semiJoin", "antiJoin",
]);

// ---- QuickInfo hover simplification (shared algorithm with demo/src/editor.ts) ----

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

function cleanChdfTypeAtoms(raw: string): string {
  let s = raw;
  s = replaceBalancedGeneric(s, "ColType", (inner) => inner.split(",")[0]?.trim() ?? inner.trim());
  s = replaceBalancedGeneric(s, "TInt", (inner) => {
    const parts = inner.split(",").map((p) => p.trim());
    const bits = parts[0] ?? "64";
    const signed = parts[1] !== "false";
    return `${signed ? "Int" : "UInt"}${bits}`;
  });
  s = replaceBalancedGeneric(s, "TStr", () => "String");
  s = replaceBalancedGeneric(s, "TEnum", (inner) => `Enum(${inner.length > 36 ? `${inner.slice(0, 33)}…` : inner})`);
  s = replaceBalancedGeneric(s, "TArray", (inner) => `Array(${inner.split(",")[0]?.trim() ?? inner.trim()})`);
  s = replaceBalancedGeneric(s, "TMap", (inner) => `Map(${inner.trim()})`);
  s = s
    .replace(/\bTBool\b/g, "Bool")
    .replace(/\bTFloat\b/g, "Float64")
    .replace(/\bTDecimal\b/g, "Decimal")
    .replace(/\bTDate\b/g, "Date")
    .replace(/\bTTime\b/g, "DateTime")
    .replace(/\bTUuid\b/g, "UUID")
    .replace(/\bTIp\b/g, "IP")
    .replace(/\bTOpaque\b/g, "Opaque")
    .replace(/\bTAny\b/g, "Any");
  return s;
}

function pickGuideDoc(symbolName: string, rawDisplay: string): FunctionDoc | null {
  if (!symbolName) return null;
  if (rawDisplay.includes("CatalogTable<") || rawDisplay.includes("SemanticModel<") || rawDisplay.includes("SemanticTable<")) {
    return null;
  }
  const looksCallable =
    rawDisplay.includes("(") ||
    rawDisplay.includes("=>") ||
    rawDisplay.startsWith("(method)") ||
    rawDisplay.startsWith("function ") ||
    /\b(ts|exact|law|build|fn|aggFn|t|param)\b/.test(symbolName);
  if (!looksCallable) return null;
  const hits = lookupDoc(symbolName);
  if (!hits.length) return null;
  if (hits.length === 1) return hits[0]!;
  if (/\bFrame</.test(rawDisplay) || /\(method\)\s+Frame\b/.test(rawDisplay)) {
    return hits.find((h) => h.category === "verb" || h.category === "terminal") ?? hits[0]!;
  }
  if (/\b(?:CoreOps|OrderOps|NumericOps|FloatOps|BoolOps|CommonKernels|OrderKernels|NumericKernels|BoolKernels|AggOps|TimeAccessors)\b/.test(rawDisplay)) {
    return hits.find((h) => h.category === "operator") ?? hits[0]!;
  }
  if (/\b(?:StringAccessors|DateAccessors|ArrayAccessors|MapAccessors)\b/.test(rawDisplay) || symbolName.includes(".")) {
    return hits.find((h) => h.category === "builtin" || h.category === "helper") ?? hits[0]!;
  }
  return hits.find((h) => h.category === "constructor" || h.category === "helper") ?? hits[0]!;
}

const CHDF_TYPE_SIGNAL = /\b(?:Frame|LocalFrame|CatalogTable|SemanticTable|SemanticModel|RowExpr|AggExpr|Expr|ColType|CoreOps|OrderOps|NumericOps|FloatOps|BoolOps|CommonKernels|NumericKernels|AggOps|StringAccessors|TimeAccessors|DateAccessors|ArrayAccessors|MapAccessors|FnNamespace|AggFnNamespace)\b/;

/**
 * Simplify verbose chdf TypeScript QuickInfo display text and enrich missing JSDoc from `chdf/guide`.
 * Returns `null` when the hover is unrelated to chdf types/symbols.
 */
export function simplifyChdfQuickInfo(
  rawDisplay: string,
  symbolName: string,
  existingDocs: string,
): { readonly display: string; readonly docs: string } | null {
  const isChdf = CHDF_TYPE_SIGNAL.test(rawDisplay) || Boolean(KNOWN_SCALAR_FN_DOCS[symbolName] && rawDisplay.includes("ScalarFnCall")) || Boolean(KNOWN_AGG_FN_DOCS[symbolName] && rawDisplay.includes("AggFnCall"));
  if (!isChdf) return null;

  let s = cleanChdfTypeAtoms(rawDisplay).replace(/\s+/g, " ").trim();
  s = replaceBalancedGeneric(s, "RowExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "AggExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "Expr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "NoInfer", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "Frame", () => "Frame");
  s = replaceBalancedGeneric(s, "LocalFrame", () => "LocalFrame");
  s = replaceBalancedGeneric(s, "CatalogTable", () => "Table");
  s = replaceBalancedGeneric(s, "SemanticTable", () => "SemanticTable");
  s = replaceBalancedGeneric(s, "SemanticModel", () => "SemanticModel");
  s = replaceBalancedGeneric(s, "CatalogOfFrames", () => "Catalog");
  s = replaceBalancedGeneric(s, "Catalog", () => "Catalog");
  s = replaceBalancedGeneric(s, "Connection", () => "Connection");
  s = replaceBalancedGeneric(s, "RowOf", () => "Row");
  s = stripMethodTypeParams(s);
  if (s.length > 160) s = `${s.slice(0, 157)}…`;

  let docs = existingDocs.trim();
  if (!docs) {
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

function templateTagKind(tsLib: typeof ts, node: ts.TaggedTemplateExpression): "expr" | "where" | null {
  const tag = node.tag;
  if (tsLib.isIdentifier(tag)) {
    if (tag.text === "expr" || tag.text === "where") return tag.text;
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

function collectFormulaNodes(tree: Formula, names: { text: string; at: number }[], calls: { name: string; at: number }[]): void {
  if (tree.kind === "name") names.push({ text: tree.text, at: tree.at });
  else if (tree.kind === "call") {
    calls.push({ name: tree.name, at: tree.at });
    for (const arg of tree.args) collectFormulaNodes(arg, names, calls);
  } else if (tree.kind === "op") {
    for (const arg of tree.args) collectFormulaNodes(arg, names, calls);
  }
}

/**
 * Validate a static `expr` / `where` template against `parseFormula()` and optional active frame columns.
 */
export function analyzeFormulaTemplate(
  tagKind: "expr" | "where",
  segments: TemplateSegments,
  columns: readonly FormulaColumnInfo[],
): FormulaDiagnostic[] {
  const diags: FormulaDiagnostic[] = [];
  let tree: Formula;
  try {
    tree = parseFormula(segments.strings);
  } catch (err) {
    if (err instanceof ChdfError) {
      const m = /at character (\d+)/.exec(err.message);
      const offset = m ? Math.max(0, Number(m[1]) - 1) : 0;
      const start = mapFormulaOffsetToSource(segments, offset);
      const detail = err.suggestion ? `${err.message} ${err.suggestion}` : err.message;
      diags.push({ code: CHDF_DIAG_FORMULA_SYNTAX, message: detail, start, length: 1 });
      return diags;
    }
    return diags;
  }

  const names: { text: string; at: number }[] = [];
  const calls: { name: string; at: number }[] = [];
  collectFormulaNodes(tree, names, calls);

  if (tagKind === "where") {
    for (const call of calls) {
      if (REDUCTION_SET.has(call.name)) {
        diags.push({
          code: CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE,
          message: `Reduction ${call.name}() cannot be used inside where\`...\` (use expr\`...\` inside .agg() instead).`,
          start: mapFormulaOffsetToSource(segments, call.at),
          length: call.name.length,
        });
      }
    }
  }

  if (columns.length > 0) {
    const colNames = columns.map((c) => c.name);
    const colSet = new Set(colNames);
    for (const ref of names) {
      if (!colSet.has(ref.text)) {
        const guess = nearest(ref.text, colNames);
        const preview = colNames.length <= 8 ? colNames.join(", ") : `${colNames.slice(0, 8).join(", ")}, …`;
        diags.push({
          code: CHDF_DIAG_FORMULA_UNKNOWN_COLUMN,
          message: `Unknown column ${JSON.stringify(ref.text)} in ${tagKind}\`...\`. ${guess ? `Did you mean ${JSON.stringify(guess)}? ` : ""}Available columns: ${preview}.`,
          start: mapFormulaOffsetToSource(segments, ref.at),
          length: ref.text.length,
        });
      }
    }
  }

  return diags;
}

/** Extract column names + simplified types from the enclosing chdf callback or Frame verb call. */
function extractActiveColumns(
  tsLib: typeof ts,
  checker: ts.TypeChecker,
  node: ts.Node,
): FormulaColumnInfo[] {
  const fromRowType = (rowType: ts.Type, loc: ts.Node): FormulaColumnInfo[] => {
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
      out.push({ name: sym.name, typeText });
    }
    return out;
  };

  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if ((tsLib.isArrowFunction(cur) || tsLib.isFunctionExpression(cur)) && cur.parameters.length === 1) {
      const param = cur.parameters[0]!;
      const pType = checker.getTypeAtLocation(param);
      const cols = fromRowType(pType, cur);
      if (cols.length) return cols;
    }
    if (tsLib.isCallExpression(cur) && tsLib.isPropertyAccessExpression(cur.expression)) {
      const methodName = cur.expression.name.text;
      if (FRAME_VERB_METHODS.has(methodName)) {
        const recvType = checker.getTypeAtLocation(cur.expression.expression);
        const cProp = recvType.getProperty("c");
        if (cProp) {
          const cType = checker.getTypeOfSymbolAtLocation(cProp, cur);
          const cols = fromRowType(cType, cur);
          if (cols.length) return cols;
        }
      }
    }
    cur = cur.parent;
  }
  return [];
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
  for (const b of BUILTIN_NAMES) {
    entries.push({
      name: b,
      kind: tsLib.ScriptElementKind.functionElement,
      sortText: `1_${b}`,
      ...(replacementSpan ? { replacementSpan } : {}),
    });
  }
  if (tagKind === "expr") {
    for (const r of REDUCTIONS) {
      entries.push({
        name: r,
        kind: tsLib.ScriptElementKind.functionElement,
        sortText: `2_${r}`,
        ...(replacementSpan ? { replacementSpan } : {}),
      });
    }
  }
  entries.push({
    name: "now",
    kind: tsLib.ScriptElementKind.functionElement,
    sortText: "2_now",
    ...(replacementSpan ? { replacementSpan } : {}),
  });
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

interface CatalogFunctions {
  readonly scalar: readonly string[];
  readonly aggregate: readonly string[];
}

function loadCatalogFunctions(path: string | undefined): CatalogFunctions | null {
  if (!path) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CatalogSnapshot>;
    if (parsed.functions && Array.isArray(parsed.functions.scalar) && Array.isArray(parsed.functions.aggregate)) {
      return { scalar: parsed.functions.scalar, aggregate: parsed.functions.aggregate };
    }
  } catch {
    // Missing or unreadable snapshot: fall back cleanly to built-in curated list.
  }
  return null;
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
): { readonly tagged: ts.TaggedTemplateExpression; readonly tagKind: "expr" | "where" } | null {
  let cur = node;
  while (cur) {
    if (tsLib.isTaggedTemplateExpression(cur)) {
      const tagKind = templateTagKind(tsLib, cur);
      if (tagKind && position > cur.template.getStart() && position < cur.template.getEnd()) {
        return { tagged: cur, tagKind };
      }
    }
    cur = cur.parent;
  }
  return null;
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

/**
 * Wrap any TypeScript `LanguageService` with chdf's hover simplification, `expr`/`where` completions
 * & diagnostics, and `fn.*`/`aggFn.*` IntelliSense.
 */
export function createChdfLanguageServiceProxy(
  tsLib: typeof ts,
  ls: ts.LanguageService,
  config: ChdfPluginConfig = {},
): ts.LanguageService {
  const catalogFns = loadCatalogFunctions(config.catalog);
  const proxy: ts.LanguageService = Object.create(null);
  for (const k of Object.keys(ls) as (keyof ts.LanguageService)[]) {
    const fnVal = ls[k];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (proxy as any)[k] = typeof fnVal === "function" ? (...args: unknown[]) => (fnVal as (...a: unknown[]) => unknown).apply(ls, args) : fnVal;
  }

  // 1. Simplified QuickInfo hovers + chdf/guide summaries
  proxy.getQuickInfoAtPosition = (fileName, position) => {
    const prior = ls.getQuickInfoAtPosition(fileName, position);
    if (!prior || config.disableHoverSimplification) return prior;
    const rawDisplay = (prior.displayParts ?? []).map((p) => p.text).join("");
    const existingDocs = (prior.documentation ?? []).map((p) => p.text).join("");
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const hovered = sf ? sf.text.slice(prior.textSpan.start, prior.textSpan.start + prior.textSpan.length) : "";
    const simplified = simplifyChdfQuickInfo(rawDisplay, hovered, existingDocs);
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
      const formulaCtx = findEnclosingFormulaTemplate(tsLib, hit, position);
      if (formulaCtx) {
        const columns = extractActiveColumns(tsLib, checker, formulaCtx.tagged);
        // Compute current identifier token span (supporting dotted built-ins like `str.lo`).
        let start = position;
        while (start > formulaCtx.tagged.template.getStart() + 1 && /[A-Za-z0-9_.]/.test(sf.text[start - 1] ?? "")) start--;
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
        const extra = getFnCompletions(tsLib, fnKind, catalogFns).filter((e) => !existing.has(e.name));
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
      const formulaCtx = findEnclosingFormulaTemplate(tsLib, hit, position);
      if (formulaCtx) {
        const cols = extractActiveColumns(tsLib, checker, formulaCtx.tagged);
        const col = cols.find((c) => c.name === entryName);
        if (col) {
          return {
            name: col.name,
            kind: tsLib.ScriptElementKind.memberVariableElement,
            kindModifiers: "",
            displayParts: [{ text: `${col.name}: ${col.typeText}`, kind: "text" }],
            documentation: [{ text: `Column of active frame (${col.typeText}).`, kind: "text" }],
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
  proxy.getSemanticDiagnostics = (fileName) => {
    const prior = ls.getSemanticDiagnostics(fileName);
    if (config.disableFormulaDiagnostics) return prior;
    const program = ls.getProgram();
    const sf = program?.getSourceFile(fileName);
    const checker = program?.getTypeChecker();
    if (!sf || !checker) return prior;

    const added: ts.Diagnostic[] = [];
    const visit = (node: ts.Node): void => {
      if (tsLib.isTaggedTemplateExpression(node)) {
        const tagKind = templateTagKind(tsLib, node);
        if (tagKind) {
          const segments = extractTemplateSegments(tsLib, node.template);
          const cols = extractActiveColumns(tsLib, checker, node);
          for (const diag of analyzeFormulaTemplate(tagKind, segments, cols)) {
            added.push({
              file: sf,
              start: diag.start,
              length: diag.length,
              messageText: diag.message,
              category: tsLib.DiagnosticCategory.Error,
              code: diag.code,
              source: "chdf",
            });
          }
        }
      }
      tsLib.forEachChild(node, visit);
    };
    visit(sf);
    return added.length ? [...prior, ...added] : prior;
  };

  return proxy;
}

/** Standard TypeScript Server Language Service Plugin factory (`tsconfig.json` `compilerOptions.plugins`). */
export function init(modules: { readonly typescript: typeof ts }): {
  create(info: { readonly languageService: ts.LanguageService; readonly config?: ChdfPluginConfig }): ts.LanguageService;
} {
  return {
    create(info) {
      return createChdfLanguageServiceProxy(modules.typescript, info.languageService, info.config ?? {});
    },
  };
}

export default init;
