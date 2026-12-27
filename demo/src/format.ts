// Quiet, high-legibility formatting for the chdf interactive playground:
// SQL with remapped spans, compact type badges, Monaco TS hover cleaning,
// exact cell display (L5), understated live telemetry, and canonical source annotations.

import type { ChDtype, Codec, Domain, Duration, FrameSourceInfo, Law, PlanNode } from "../../spec/contracts.ts";
import { civilDate, instantISO, parseDtype } from "../../src/dtype.ts";
import {
  formatCell,
  formatCompiledSummary,
  formatFrameSummary,
  formatHumanBytes,
  formatHumanCount,
  formatSql,
  formatSqlWithMap,
  formatTablePreview,
  type CompiledLike,
  type FrameLike,
  type PreviewableTable,
  type TablePreviewOptions,
} from "../../src/format.ts";

export {
  formatCell,
  formatCompiledSummary,
  formatFrameSummary,
  formatHumanBytes,
  formatHumanCount,
  formatSql,
  formatSqlWithMap,
  formatTablePreview,
};
export type { CompiledLike, FrameLike, PreviewableTable, TablePreviewOptions };

// ---- Elapsed time & exact integer grouping ----------------------------------

const toBigInt = (n: number | bigint): bigint =>
  typeof n === "bigint" ? n : BigInt(Math.trunc(n));

function addThousandsSep(intStr: string): string {
  const neg = intStr.startsWith("-");
  const digits = neg ? intStr.slice(1) : intStr;
  if (digits.length <= 3) return intStr;
  const out: string[] = [];
  let i = digits.length;
  while (i > 3) {
    out.push(digits.slice(i - 3, i));
    i -= 3;
  }
  out.push(digits.slice(0, i));
  out.reverse();
  return `${neg ? "-" : ""}${out.join(",")}`;
}

function formatExactInt(n: number | bigint): string {
  if (typeof n === "bigint") return addThousandsSep(n.toString());
  if (!Number.isFinite(n)) return String(n);
  return addThousandsSep(String(Math.trunc(n)));
}

/** Format an elapsed duration cleanly (`0.0 ms`, `0.4 ms`, `13.2 ms`, `19 ms`, `1.24 s`). */
export function formatElapsedMs(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms);
  const clamped = ms < 0 ? 0 : ms;
  if (clamped >= 1000) {
    const sec = clamped / 1000;
    return sec >= 100 ? `${sec.toFixed(1)} s` : `${sec.toFixed(2)} s`;
  }
  if (clamped >= 100) return `${Math.round(clamped)} ms`;
  if (clamped < 0.05) return "0.0 ms";
  if (clamped >= 10 && Math.abs(clamped - Math.round(clamped)) < 0.05) {
    return `${Math.round(clamped)} ms`;
  }
  return `${clamped.toFixed(1)} ms`;
}

/** Format a wire codec name concisely for quiet telemetry. */
export function formatCodecLabel(codec: Codec | string | undefined): string {
  switch (codec) {
    case "arrow_lz4_worker":
      return "Arrow LZ4";
    case "arrow_zstd_worker":
      return "Arrow Zstd";
    case "arrow_uncompressed":
      return "Arrow";
    case "row_binary":
      return "RowBinary";
    default:
      return codec ?? "RowBinary";
  }
}

// ---- Compact type badges ----------------------------------------------------

export type TypeFamily = "num" | "str" | "enum" | "date" | "bool" | "other";

export interface TypeBadge {
  readonly short: string;
  readonly full: string;
  readonly nullable: boolean;
  readonly family: TypeFamily;
}

function unwrapDtypeFlags(dtype: ChDtype): { readonly inner: ChDtype; readonly nullable: boolean } {
  let cur = dtype;
  let nullable = false;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality") {
    if (cur.kind === "nullable") nullable = true;
    cur = cur.inner;
  }
  return { inner: cur, nullable };
}

function shortDtype(dtype: ChDtype): { readonly short: string; readonly family: TypeFamily } {
  const { inner, nullable } = unwrapDtypeFlags(dtype);
  let base: string;
  let family: TypeFamily;
  switch (inner.kind) {
    case "int":
      base = `${inner.signed ? "" : "U"}Int${inner.bits}`;
      family = "num";
      break;
    case "float":
      base = `Float${inner.bits}`;
      family = "num";
      break;
    case "decimal":
      base = `Decimal(${inner.precision},${inner.scale})`;
      family = "num";
      break;
    case "string":
      base = inner.fixed !== undefined ? `FixedString(${inner.fixed})` : "String";
      family = "str";
      break;
    case "enum":
      base = `Enum${inner.bits}(${inner.members.length})`;
      family = "enum";
      break;
    case "date":
      base = inner.wide ? "Date32" : "Date";
      family = "date";
      break;
    case "datetime":
      base = "DateTime";
      family = "date";
      break;
    case "datetime64":
      base = `DateTime64(${inner.precision})`;
      family = "date";
      break;
    case "bool":
      base = "Bool";
      family = "bool";
      break;
    case "uuid":
      base = "UUID";
      family = "str";
      break;
    case "ipv4":
      base = "IPv4";
      family = "str";
      break;
    case "ipv6":
      base = "IPv6";
      family = "str";
      break;
    case "array":
      base = `Array<${shortDtype(inner.item).short}>`;
      family = "other";
      break;
    case "map":
      base = `Map<${shortDtype(inner.key).short},${shortDtype(inner.value).short}>`;
      family = "other";
      break;
    case "tuple":
      base = `Tuple(${inner.elements.length})`;
      family = "other";
      break;
    case "opaque":
      base = inner.text.length > 28 ? `${inner.text.slice(0, 27)}…` : inner.text;
      family = "other";
      break;
    default:
      base = "Any";
      family = "other";
      break;
  }
  return { short: nullable ? `${base}?` : base, family };
}

/** Produce a calm, compact badge label for any ClickHouse type while preserving `full`. */
export function formatTypeBadge(typeText: string): TypeBadge {
  const full = typeText.trim();
  if (!full) return { short: "Any", full: "", nullable: false, family: "other" };
  const parsed = parseDtype(full);
  const { nullable } = unwrapDtypeFlags(parsed);
  const { short, family } = shortDtype(parsed);
  return { short, full, nullable, family };
}

// ---- Monaco TypeScript QuickInfo hover cleaning -----------------------------

/** Find the matching `>` for a `<` at `openIdx`, respecting quotes and nested brackets. */
function findMatchingAngle(text: string, openIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "<") {
      depth++;
    } else if (ch === ">") {
      // Skip `=>` arrows inside function types
      if (i > 0 && text[i - 1] === "=") continue;
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split top-level comma-separated generic type arguments. */
function splitTypeArgs(inner: string): string[] {
  const out: string[] = [];
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "<") angle++;
    else if (ch === ">" && !(i > 0 && inner[i - 1] === "=")) angle = Math.max(0, angle - 1);
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "," && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail || out.length > 0) out.push(tail);
  return out;
}

const OPS_MIXIN_NAMES = new Set([
  "NumericOps",
  "OrderOps",
  "BoolOps",
  "FloatOps",
  "NumericKernels",
  "OrderKernels",
  "BoolKernels",
  "StringKernels",
  "CommonKernels",
  "StringAccessors",
  "BytesAccessors",
  "EnumAccessors",
  "TimeAccessors",
  "DateAccessors",
  "MapAccessors",
  "ArrayAccessors",
  "JsonAccessors",
  "TupleAccessors",
  "DynamicAccessors",
  "OpsFor",
  "IfRow",
  "SortOps",
  "AggOps",
  "unknown",
]);

function applyNullable(base: string, flag: string | undefined): string {
  const f = (flag ?? "").trim();
  if (f === "true") return `Nullable(${base})`;
  if (f === "boolean") return `${base}?`;
  return base;
}

function summarizeUnion(unionText: string, maxItems = 6): string {
  const parts: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < unionText.length; i++) {
    const ch = unionText[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "|") {
      parts.push(unionText.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(unionText.slice(start).trim());
  const nonEmpty = parts.filter(Boolean);
  if (nonEmpty.length <= maxItems) return nonEmpty.join(" | ");
  return `${nonEmpty.slice(0, maxItems).join(" | ")} | … (+${nonEmpty.length - maxItems})`;
}

/** Replace every balanced `Name<...>` occurrence matching `name` using `transform`. */
function replaceGeneric(
  text: string,
  name: string,
  transform: (args: readonly string[]) => string | null,
): string {
  const re = new RegExp(`\\b${name}<`, "g");
  let out = "";
  let cursor = 0;
  for (;;) {
    re.lastIndex = cursor;
    const m = re.exec(text);
    if (!m) break;
    const start = m.index;
    const open = start + name.length;
    const close = findMatchingAngle(text, open);
    if (close < 0) break;
    const args = splitTypeArgs(text.slice(open + 1, close));
    const replacement = transform(args);
    if (replacement !== null) {
      out += text.slice(cursor, start) + replacement;
      cursor = close + 1;
    } else {
      out += text.slice(cursor, open + 1);
      cursor = open + 1;
    }
  }
  return out + text.slice(cursor);
}

/** Collapse verbose `CoreOps<"row" | "agg", T, N> & ... & SortOps | AggOps<T, N>` intersections. */
function collapseCoreOpsIntersections(text: string): string {
  const re = /\bCoreOps</g;
  let out = "";
  let cursor = 0;
  for (;;) {
    re.lastIndex = cursor;
    const m = re.exec(text);
    if (!m) break;
    const start = m.index;
    const open = start + "CoreOps".length;
    const close = findMatchingAngle(text, open);
    if (close < 0) break;
    const args = splitTypeArgs(text.slice(open + 1, close));
    const kindLit = (args[0] ?? "").trim();
    const rawT = (args[1] ?? "Any").trim();
    const rawN = (args[2] ?? "false").trim();

    // Advance across `& <Mixin>(<...>)?` (and TS `& ... N more ...` truncation) terms that belong to Val<K, T, N>
    let end = close + 1;
    for (;;) {
      const rest = text.slice(end);
      const more = /^\s*&\s*\.\.\.\s*\d+\s+more\s*\.\.\./.exec(rest);
      if (more) {
        end += more[0].length;
        continue;
      }
      const amp = /^\s*&\s*([A-Za-z_]\w*)/.exec(rest);
      if (!amp) break;
      const ident = amp[1]!;
      if (!OPS_MIXIN_NAMES.has(ident)) break;
      let nextPos = end + amp[0].length;
      if (text[nextPos] === "<") {
        const mixinClose = findMatchingAngle(text, nextPos);
        if (mixinClose < 0) break;
        nextPos = mixinClose + 1;
      }
      end = nextPos;
      if (ident === "SortOps" || ident === "AggOps") break;
    }

    const cleanedInner = applyNullable(cleanDTypeFragment(rawT), rawN);
    const wrapper =
      kindLit === '"agg"' || kindLit === "'agg'"
        ? "AggExpr"
        : kindLit === '"row"' || kindLit === "'row'"
          ? "RowExpr"
          : "Expr";
    out += text.slice(cursor, start) + `${wrapper}<${cleanedInner}>`;
    cursor = end;
  }
  return out + text.slice(cursor);
}

function cleanDTypeFragment(raw: string): string {
  let s = raw.trim();

  // Recursively clean nested generic chdf type wrappers
  s = replaceGeneric(s, "ColType", ([tArg, nArg]) => {
    if (!tArg) return null;
    return applyNullable(cleanDTypeFragment(tArg), nArg);
  });

  s = replaceGeneric(s, "TInt", ([width, signed]) => {
    const w = (width ?? "").trim();
    const sgn = (signed ?? "").trim();
    if (!w || w === "IntWidth") {
      return sgn === "false" ? "UInt" : "Int";
    }
    if (sgn === "false") return `UInt${w}`;
    if (sgn === "true") return `Int${w}`;
    return `Int${w}`;
  });

  s = replaceGeneric(s, "TStr", ([hint, brand]) => {
    const h = (hint ?? "").trim();
    const b = (brand ?? "").trim();
    const hasBrand =
      b.length > 0 &&
      b !== "string" &&
      b !== "any" &&
      b !== "never" &&
      b !== "unknown" &&
      b !== '""' &&
      b !== "''";
    const base = hasBrand ? `String<${b}>` : "String";
    if (!h || h === "string") return base;
    return `${base} (${summarizeUnion(h)})`;
  });

  s = replaceGeneric(s, "TEnum", ([labels]) => {
    const l = (labels ?? "").trim();
    if (!l || l === "string") return "Enum";
    return `Enum(${summarizeUnion(l)})`;
  });

  s = replaceGeneric(s, "TArray", ([item, itemNull]) => {
    if (!item) return "Array";
    return `Array(${applyNullable(cleanDTypeFragment(item), itemNull)})`;
  });

  s = replaceGeneric(s, "TMap", ([k, v]) => {
    if (!k || !v) return "Map";
    return `Map(${cleanDTypeFragment(k)}, ${cleanDTypeFragment(v)})`;
  });

  s = replaceGeneric(s, "TTuple", (args) => {
    const rawItems = args.join(", ").trim();
    if (!rawItems) return "Tuple";
    const stripped = rawItems.replace(/^readonly\s+/, "").replace(/^\[([\s\S]*)\]$/, "$1").trim();
    return stripped ? `Tuple(${cleanDTypeFragment(stripped)})` : "Tuple";
  });

  s = replaceGeneric(s, "TInvalid", ([msg]) => (msg ? `Invalid(${msg})` : "Invalid"));
  s = replaceGeneric(s, "Suggest", ([hint]) => (hint ? `${summarizeUnion(hint)} | string` : "string"));

  // Bare marker types (without generic args)
  s = s
    .replace(/\bTInt\b/g, "Int")
    .replace(/\bTFloat\b/g, "Float64")
    .replace(/\bTDecimal\b/g, "Decimal")
    .replace(/\bTBool\b/g, "Bool")
    .replace(/\bTDate\b/g, "Date")
    .replace(/\bTTime\b/g, "DateTime")
    .replace(/\bTStr\b/g, "String")
    .replace(/\bTEnum\b/g, "Enum")
    .replace(/\bTUuid\b/g, "UUID")
    .replace(/\bTIp\b/g, "IP")
    .replace(/\bTJson\b/g, "JSON")
    .replace(/\bTTuple\b/g, "Tuple")
    .replace(/\bTOpaque\b/g, "Opaque")
    .replace(/\bTAny\b/g, "Any")
    .replace(/\s*\|\s*\(string\s*&\s*\{\}\)/g, " | string");

  return s;
}

/**
 * Clean verbose TypeScript QuickInfo strings from Monaco into calm, readable
 * ClickHouse / chdf type signatures (`UInt32`, `Nullable(Float64)`, `Enum(...)`, `RowExpr<...>`, `AggExpr<...>`).
 */
export function cleanTsHoverText(raw: string): string {
  if (!raw) return raw;
  let out = collapseCoreOpsIntersections(raw);

  // Clean explicit Val / Expr / Agg wrappers as well
  out = replaceGeneric(out, "Val", ([kArg, tArg, nArg]) => {
    if (!kArg || !tArg) return null;
    const k = kArg.trim();
    const inner = applyNullable(cleanDTypeFragment(tArg), nArg);
    if (k === '"agg"' || k === "'agg'") return `AggExpr<${inner}>`;
    if (k === '"row"' || k === "'row'") return `RowExpr<${inner}>`;
    return `Expr<${inner}>`;
  });
  out = replaceGeneric(out, "Expr", ([tArg, nArg]) => {
    if (!tArg) return null;
    return `RowExpr<${applyNullable(cleanDTypeFragment(tArg), nArg)}>`;
  });
  out = replaceGeneric(out, "Agg", ([tArg, nArg]) => {
    if (!tArg) return null;
    return `AggExpr<${applyNullable(cleanDTypeFragment(tArg), nArg)}>`;
  });

  out = cleanDTypeFragment(out);
  return out;
}

function replaceBalancedGeneric(
  text: string,
  name: string,
  formatInner: (inner: string) => string,
): string {
  const re = new RegExp(`\\b${name}<`, "g");
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const openIdx = start + name.length;
    const closeIdx = findMatchingAngle(text, openIdx);
    if (closeIdx < 0) {
      // TypeScript truncates huge container types with `... N more ...` without a closing `>`.
      out += text.slice(pos, start) + formatInner(text.slice(openIdx + 1));
      return out;
    }
    out += text.slice(pos, start) + formatInner(text.slice(openIdx + 1, closeIdx));
    pos = closeIdx + 1;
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
    const closeIdx = findMatchingAngle(text, openIdx);
    if (closeIdx < 0) break;
    // Strip generic parameter list only when immediately followed by `(` (function/method call signature)
    if (text[closeIdx + 1] === "(" && closeIdx - openIdx >= 6) {
      out += text.slice(pos, m.index + m[1]!.length);
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return out + text.slice(pos);
}

/**
 * Simplify a cleaned TypeScript QuickInfo display string into a concise, human-legible
 * signature matching `src/ts-plugin.ts`: unwraps `RowExpr`/`AggExpr`/`Expr`/`NoInfer`,
 * collapses structural container generics (including TS-truncated ones), strips noisy method
 * type parameters, and trims cleanly on token boundaries.
 */
export function simplifyTypeSignature(cleanedDisplay: string, maxLength = 400): string {
  let s = cleanedDisplay.replace(/\s+/g, " ").trim();
  if (!s) return "";
  // Strip verbose TS declaration prefixes
  s = s
    .replace(/^\((?:property|parameter|local var|var|const|let)\)\s+/, "")
    .replace(/^\(method\)\s+/, "")
    .replace(/^(?:const|var|let|function)\s+/, "");
  // Unwrap RowExpr<T> / AggExpr<T> / Expr<T> / NoInfer<T> wrappers into plain ClickHouse types
  s = replaceBalancedGeneric(s, "RowExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "AggExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "Expr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "NoInfer", (inner) => inner.trim());
  // Collapse huge structural container types into concise names (synced with src/ts-plugin.ts)
  s = replaceBalancedGeneric(s, "LocalFrame", () => "LocalFrame");
  s = replaceBalancedGeneric(s, "FrameLike", () => "FrameLike");
  s = replaceBalancedGeneric(s, "SameFrame", () => "Frame");
  s = replaceBalancedGeneric(s, "FrameFn", () => "FrameFn");
  s = replaceBalancedGeneric(s, "Frame", () => "Frame");
  s = replaceBalancedGeneric(s, "CatalogTable", () => "Table");
  s = replaceBalancedGeneric(s, "UnopenedTable", () => "UnopenedTable");
  s = replaceBalancedGeneric(s, "Table", () => "Table");
  s = replaceBalancedGeneric(s, "SemanticTable", () => "SemanticTable");
  s = replaceBalancedGeneric(s, "SemanticModel", () => "SemanticModel");
  s = replaceBalancedGeneric(s, "ModelOverlay", () => "ModelOverlay");
  s = replaceBalancedGeneric(s, "SchemaOfSpec", () => "Schema");
  s = replaceBalancedGeneric(s, "InferredInlineSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "SummarizedSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "RollupSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "InferOverlaySemantics", () => "Semantics");
  s = replaceBalancedGeneric(s, "ResolveModelSemantics", () => "Semantics");
  s = replaceBalancedGeneric(s, "MergeSemantics", () => "Semantics");
  s = replaceBalancedGeneric(s, "CatalogOfFrames", () => "Catalog");
  s = replaceBalancedGeneric(s, "Catalog", () => "Catalog");
  s = replaceBalancedGeneric(s, "Connection", () => "Connection");
  s = replaceBalancedGeneric(s, "ModelRowOf", () => "Row");
  s = replaceBalancedGeneric(s, "RowOf", () => "Row");
  // Strip intimidating TypeScript generic parameter lists on verbs like `select<const K extends ...>(`
  s = stripMethodTypeParams(s);
  if (s.length > maxLength) {
    const cut = s.slice(0, Math.max(1, maxLength - 3));
    const boundary = Math.max(cut.lastIndexOf(", "), cut.lastIndexOf(" | "), cut.lastIndexOf(" "));
    const minBoundary = Math.floor(maxLength * 0.75);
    s = `${(boundary >= minBoundary ? cut.slice(0, boundary) : cut).trimEnd()}…`;
  }
  return s;
}

// ---- Cell display formatting (exact raw tooltip, calm aligned text) ---------

export interface CellDisplay {
  readonly text: string;
  readonly raw: string;
  readonly align: "left" | "right";
  readonly kind: "null" | "nan" | "num" | "enum" | "date" | "text";
}

function isDecimalValue(v: unknown): v is { readonly unscaled: bigint; readonly scale: number; toString(): string } {
  return (
    v !== null &&
    typeof v === "object" &&
    "unscaled" in v &&
    "scale" in v &&
    typeof (v as { unscaled?: unknown }).unscaled === "bigint" &&
    typeof (v as { scale?: unknown }).scale === "number"
  );
}

function isDateValue(v: unknown): v is { readonly days: number; toISOString(): string } {
  return (
    v !== null &&
    typeof v === "object" &&
    "days" in v &&
    typeof (v as { days?: unknown }).days === "number" &&
    "toISOString" in v &&
    typeof (v as { toISOString?: unknown }).toISOString === "function"
  );
}

function isInstantValue(v: unknown): v is { readonly ticks: bigint; readonly precision: number; toISOString(): string } {
  return (
    v !== null &&
    typeof v === "object" &&
    "ticks" in v &&
    "precision" in v &&
    typeof (v as { ticks?: unknown }).ticks === "bigint" &&
    "toISOString" in v &&
    typeof (v as { toISOString?: unknown }).toISOString === "function"
  );
}

function formatGroupedDecimalString(exact: string): string {
  const dot = exact.indexOf(".");
  if (dot < 0) return addThousandsSep(exact);
  return `${addThousandsSep(exact.slice(0, dot))}${exact.slice(dot)}`;
}

function formatFloatDisplay(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Object.is(n, -0)) return "-0";
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return addThousandsSep(String(n));
  const abs = Math.abs(n);
  if (abs >= 1e15) return n.toExponential(2);
  if (abs > 0 && abs < 0.01) return n.toPrecision(3);
  const fixed = n.toFixed(2);
  return formatGroupedDecimalString(fixed);
}

/**
 * Format a single result cell for data-grid presentation:
 * - Right-aligned grouped integers & cleanly rounded floats (exact value kept in `raw`)
 * - Exact string (never float-rounded) for `DecimalValue` and `bigint` (L5)
 * - Clean ISO dates & timestamps for `DateValue` / `InstantValue`
 * - Distinct `"null"` / `"nan"` / `"enum"` kinds for understated pills
 */
export function formatCellDisplay(value: unknown, typeText: string, columnName?: string): CellDisplay {
  const parsed = typeText ? parseDtype(typeText) : ({ kind: "opaque", text: "" } as const);
  const base = unwrapDtypeFlags(parsed).inner;
  const numericCol = base.kind === "int" || base.kind === "float" || base.kind === "decimal";
  const noGroupInt = columnName !== undefined && /(?:^|_)(?:year|id|parent)$|Year$|Id$/i.test(columnName);

  if (value === null || value === undefined) {
    return { text: "NULL", raw: "NULL", align: numericCol ? "right" : "left", kind: "null" };
  }

  if (typeof value === "number" && Number.isNaN(value)) {
    return { text: "NaN", raw: "NaN", align: "right", kind: "nan" };
  }

  if (isDecimalValue(value)) {
    const raw = value.toString();
    return { text: formatGroupedDecimalString(raw), raw, align: "right", kind: "num" };
  }

  if (isDateValue(value)) {
    const iso = value.toISOString();
    return { text: iso, raw: iso, align: "left", kind: "date" };
  }

  if (isInstantValue(value)) {
    const iso = value.toISOString();
    return { text: iso, raw: iso, align: "left", kind: "date" };
  }

  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    return { text: iso, raw: iso, align: "left", kind: "date" };
  }

  if (typeof value === "bigint") {
    const raw = value.toString();
    return { text: noGroupInt ? raw : addThousandsSep(raw), raw, align: "right", kind: "num" };
  }

  if (typeof value === "number") {
    const raw = Object.is(value, -0) ? "-0" : String(value);
    const text = base.kind === "int" && Number.isFinite(value)
      ? (noGroupInt ? String(Math.trunc(value)) : addThousandsSep(String(Math.trunc(value))))
      : formatFloatDisplay(value);
    return { text, raw, align: "right", kind: "num" };
  }

  if (typeof value === "boolean") {
    const s = value ? "true" : "false";
    return { text: s, raw: s, align: "left", kind: "enum" };
  }

  if (typeof value === "string") {
    const text = value.replace(/[\r\n\t]+/g, " ");
    if (base.kind === "enum") return { text, raw: value, align: "left", kind: "enum" };
    if (base.kind === "date" || base.kind === "datetime" || base.kind === "datetime64") {
      return { text, raw: value, align: "left", kind: "date" };
    }
    return { text, raw: value, align: "left", kind: "text" };
  }

  const text = formatCell(value);
  return { text, raw: text, align: "left", kind: "text" };
}

// ---- Quiet live telemetry line ----------------------------------------------

export type TelemetryState =
  | {
      readonly mode: "typing";
      readonly tableName?: string;
      readonly tableRows?: bigint | number;
      readonly compileMs: number;
      readonly advisoryCount: number;
    }
  | {
      readonly mode: "streaming";
      readonly rowsRead?: bigint | number;
      readonly totalRows?: bigint | number;
      readonly bytesRead?: bigint | number;
      readonly elapsedMs: number;
    }
  | {
      readonly mode: "live";
      readonly resultRows: number;
      readonly tableRows?: bigint | number;
      readonly rowsRead?: bigint | number;
      readonly bytesRead?: bigint | number;
      readonly elapsedMs: number;
      readonly codecLabel?: string;
      readonly complete: boolean | "unknown";
      readonly host?: string;
    }
  | {
      readonly mode: "budget-stop";
      readonly estimatedRows: bigint | number;
      readonly budgetRows?: bigint | number;
      readonly elapsedMs?: number;
    }
  | {
      readonly mode: "cache";
      readonly resultRows: number;
      readonly tier?: "memory" | "inflight" | "persistent";
      readonly elapsedMs?: number;
    }
  | {
      readonly mode: "local";
      readonly resultRows: number;
      readonly elapsedMs: number;
    }
  | {
      readonly mode: "offline";
      readonly sampleRows?: number;
      readonly compileMs?: number;
    };

/** Render any of the 7 quiet single-line playground telemetry states. */
export function formatTelemetryLine(state: TelemetryState): string {
  switch (state.mode) {
    case "typing": {
      const parts: string[] = [];
      if (state.tableName) parts.push(state.tableName);
      if (state.tableRows !== undefined) {
        const rows = toBigInt(state.tableRows);
        if (rows > 0n) parts.push(`${formatHumanCount(rows)} rows`);
      }
      parts.push(`compiled ${formatElapsedMs(state.compileMs)}`);
      parts.push(`${state.advisoryCount} ${state.advisoryCount === 1 ? "advisory" : "advisories"}`);
      return parts.join(" · ");
    }

    case "streaming": {
      const parts: string[] = [];
      if (state.rowsRead !== undefined && state.totalRows !== undefined && toBigInt(state.totalRows) > 0n) {
        parts.push(`scanning ${formatHumanCount(state.rowsRead)} / ${formatHumanCount(state.totalRows)} rows`);
      } else if (state.rowsRead !== undefined) {
        parts.push(`scanning ${formatHumanCount(state.rowsRead)} rows`);
      } else {
        parts.push("running query");
      }
      if (state.bytesRead !== undefined) parts.push(formatHumanBytes(state.bytesRead));
      parts.push(formatElapsedMs(state.elapsedMs));
      return parts.join(" · ");
    }

    case "live": {
      const parts: string[] = [
        `${formatExactInt(state.resultRows)} ${state.resultRows === 1 ? "row" : "rows"}`,
      ];
      const tableRows = state.tableRows !== undefined ? toBigInt(state.tableRows) : 0n;
      const rowsRead = state.rowsRead !== undefined ? toBigInt(state.rowsRead) : undefined;
      const bytesPart = state.bytesRead !== undefined ? ` (${formatHumanBytes(state.bytesRead)})` : "";
      if (rowsRead !== undefined) {
        if (tableRows > 0n && rowsRead > 0n && tableRows > rowsRead * 4n) {
          parts.push(
            `pruned ${formatHumanCount(tableRows)} \u2192 ${formatExactInt(rowsRead)} rows${bytesPart} in ${formatElapsedMs(state.elapsedMs)}`,
          );
        } else {
          parts.push(`scanned ${formatExactInt(rowsRead)} rows${bytesPart} in ${formatElapsedMs(state.elapsedMs)}`);
        }
      } else {
        parts.push(`in ${formatElapsedMs(state.elapsedMs)}`);
      }
      if (state.codecLabel) parts.push(state.codecLabel);
      parts.push(
        state.complete === true ? "complete" : state.complete === false ? "incomplete" : "completeness unknown",
      );
      if (state.host) parts.push(state.host);
      return parts.join(" · ");
    }

    case "budget-stop": {
      const parts: string[] = ["stopped before scan"];
      const est = formatExactInt(state.estimatedRows);
      const budgetNote = state.budgetRows !== undefined ? ` (budget ${formatHumanCount(state.budgetRows)})` : "";
      parts.push(`estimated ${est} rows${budgetNote}`);
      if (state.elapsedMs !== undefined) parts.push(`checked in ${formatElapsedMs(state.elapsedMs)}`);
      return parts.join(" · ");
    }

    case "cache": {
      const tier = state.tier ?? "memory";
      return [
        `${formatExactInt(state.resultRows)} ${state.resultRows === 1 ? "row" : "rows"}`,
        `${tier} cache`,
        formatElapsedMs(state.elapsedMs ?? 0),
        "0 B network",
      ].join(" · ");
    }

    case "local": {
      return [
        "local",
        `${formatExactInt(state.resultRows)} ${state.resultRows === 1 ? "row" : "rows"} in ${formatElapsedMs(state.elapsedMs)}`,
        "0 B network",
      ].join(" · ");
    }

    case "offline": {
      const parts: string[] = ["offline snapshot"];
      if (state.sampleRows !== undefined) {
        parts.push(`${formatExactInt(state.sampleRows)} sample ${state.sampleRows === 1 ? "row" : "rows"}`);
      }
      if (state.compileMs !== undefined) {
        parts.push(`compiled ${formatElapsedMs(state.compileMs)}`);
      }
      return parts.join(" · ");
    }
  }
}

// ---- Granule-pruning gauge, enum display folding & table micro-helpers ------

export interface TelemetryGaugeInfo {
  readonly scannedRatio: number;
  readonly overBudget?: boolean;
  readonly capRatio?: number;
  readonly pctLabel: string;
  readonly title: string;
}

/**
 * Format the fraction of table rows scanned concisely (`<0.001%`, `0.001%`, `1.2%`, `100%`).
 */
export function formatPrunedPercent(rowsRead: number | bigint, tableRows: number | bigint): string {
  const num = Number(rowsRead);
  const den = Number(tableRows);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return "0%";
  const pct = (num / den) * 100;
  if (pct < 0.001) return "<0.001%";
  if (pct < 0.01) return `${pct.toFixed(3)}%`;
  if (pct < 0.1) return `${pct.toFixed(2)}%`;
  if (pct < 9.95) return `${pct.toFixed(1)}%`;
  if (pct >= 99.95) return "100%";
  return `${Math.round(pct)}%`;
}

/**
 * Derive structured parameters for the inline `.telemetry-bar` pruning gauge SVG on
 * pruned live runs (`0.001%`) and `budget-stop` refusals (`224× cap`).
 */
export function describeTelemetryGauge(state: TelemetryState): TelemetryGaugeInfo | null {
  if (state.mode === "live") {
    const tableRows = state.tableRows !== undefined ? toBigInt(state.tableRows) : 0n;
    const rowsRead = state.rowsRead !== undefined ? toBigInt(state.rowsRead) : undefined;
    if (tableRows <= 0n || rowsRead === undefined || rowsRead < 0n) return null;
    const rawRatio = Number(rowsRead) / Number(tableRows);
    const scannedRatio = Math.max(0, Math.min(1, Number.isFinite(rawRatio) ? rawRatio : 0));
    const pctLabel = formatPrunedPercent(rowsRead, tableRows);
    const title = `Scanned ${formatExactInt(rowsRead)} of ${formatHumanCount(tableRows)} rows (${pctLabel})`;
    return { scannedRatio, pctLabel, title };
  }

  if (state.mode === "budget-stop") {
    const est = toBigInt(state.estimatedRows);
    if (est <= 0n) return null;
    const cap = state.budgetRows !== undefined ? toBigInt(state.budgetRows) : 0n;
    if (cap > 0n) {
      const mult = Number(est) / Number(cap);
      const pctLabel =
        mult >= 10 ? `${Math.round(mult)}× cap` : mult >= 1 ? `${mult.toFixed(1)}× cap` : `${formatPrunedPercent(est, cap)} cap`;
      const capRatio = Math.max(0.01, Math.min(0.85, Number(cap) / Number(est)));
      const title = `Refused before scan: estimated ${formatExactInt(est)} rows vs ${formatHumanCount(cap)} budget (${pctLabel})`;
      return { scannedRatio: 1, overBudget: true, capRatio, pctLabel, title };
    }
    return {
      scannedRatio: 1,
      overBudget: true,
      capRatio: 0.12,
      pctLabel: "over cap",
      title: `Refused before scan: estimated ${formatExactInt(est)} rows`,
    };
  }

  return null;
}

/**
 * Collapse long ClickHouse Enum parameter placeholders (e.g. `{_chdf_p0:Enum8('A' = 1, ...)}`)
 * to `{_chdf_p0:Enum8(23)}` for display without altering raw SQL or source-map offsets.
 */
export function foldEnumInToken(token: string): { readonly short: string; readonly full: string } | null {
  if (token.length <= 56 || !token.startsWith("{") || !token.endsWith("}")) return null;
  const colon = token.indexOf(":");
  if (colon <= 1) return null;
  const name = token.slice(1, colon);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  const typePart = token.slice(colon + 1, -1);
  if (!/\bEnum(?:8|16)\(/.test(typePart)) return null;

  let out = "";
  let cursor = 0;
  let replaced = false;
  const re = /\b(Enum(?:8|16))\(/g;
  for (;;) {
    re.lastIndex = cursor;
    const m = re.exec(typePart);
    if (!m) break;
    const start = m.index;
    const open = start + m[1]!.length;
    let i = open + 1;
    let quote: string | null = null;
    let depth = 1;
    let commas = 0;
    let hasContent = false;
    while (i < typePart.length && depth > 0) {
      const ch = typePart[i]!;
      if (quote !== null) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === quote) {
          if (typePart[i + 1] === quote) {
            i += 2;
            continue;
          }
          quote = null;
        }
      } else if (ch === "'") {
        quote = "'";
        hasContent = true;
      } else if (ch === "(") {
        depth++;
        hasContent = true;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      } else if (ch === "," && depth === 1) {
        commas++;
      } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
        hasContent = true;
      }
      i++;
    }
    if (depth !== 0) return null;
    const members = hasContent ? commas + 1 : 0;
    out += typePart.slice(cursor, start) + `${m[1]!}(${members})`;
    cursor = i + 1;
    replaced = true;
  }

  if (!replaced) return null;
  out += typePart.slice(cursor);
  const short = `{${name}:${out}}`;
  if (short.length >= token.length) return null;
  return { short, full: token };
}

const MIDNIGHT_UTC_RE = /^(-?\d{4,}-\d{2}-\d{2})([T ]00:00:00(?:\.0+)?(?:Z|\+00:00)?)$/;

/**
 * Split a formatted midnight-UTC ISO timestamp into its date prefix and muted time suffix
 * (`"2024-01-01T00:00:00Z"` -> `{ date: "2024-01-01", suffix: "T00:00:00Z" }`).
 */
export function splitMidnightUtc(formatted: string): { readonly date: string; readonly suffix: string } | null {
  const m = MIDNIGHT_UTC_RE.exec(formatted.trim());
  if (!m) return null;
  return { date: m[1]!, suffix: m[2]! };
}

/**
 * Return `true` when a column has at least one non-null timestamp and every non-null value
 * falls on midnight UTC (`00:00:00Z`), allowing results tables to visually mute the suffix.
 */
export function detectUniformMidnightUtc(values: readonly unknown[]): boolean {
  let seen = 0;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    let text: string;
    if (typeof v === "string") {
      text = v;
    } else if (isInstantValue(v)) {
      text = v.toISOString();
    } else if (v instanceof Date) {
      text = Number.isNaN(v.getTime()) ? "" : v.toISOString();
    } else {
      return false;
    }
    if (!splitMidnightUtc(text)) return false;
    seen++;
  }
  return seen > 0;
}

const NON_MICRO_BAR_COL_RE = /year|id$|_id$|code|zip|port|rank/i;

/**
 * Return `true` when a numeric ClickHouse column is suitable for subtle inline micro-bars
 * (excluding identifier, year, code, zip, port, and rank columns).
 */
export function shouldShowMicroBar(colName: string, typeText: string): boolean {
  if (!typeText.trim()) return false;
  if (NON_MICRO_BAR_COL_RE.test(colName)) return false;
  const base = unwrapDtypeFlags(parseDtype(typeText)).inner;
  return base.kind === "int" || base.kind === "float" || base.kind === "decimal";
}

// ---- Canonical source human annotations -------------------------------------

const TEMPORAL_LIT_RE =
  /^(-?\d+):(Date32|Date|DateTime64\(\s*(\d)\s*(?:,\s*'[^']*')?\)|DateTime(?:\(\s*'[^']*'\s*\))?)(?![A-Za-z0-9_])/;

/**
 * Annotate canonical source temporal integer literals with inline ISO comments
 * for readability (e.g. `19723:Date` -> `19723:Date /* 2024-01-01 *\/`), skipping quoted strings.
 */
export function annotateCanonicalSource(source: string): string {
  if (!source) return source;
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    // Preserve single-quoted strings and backtick-quoted identifiers untouched
    if (ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < n) {
        if (source[j] === ch) {
          if (source[j + 1] === ch) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }
    // Preserve existing block comments untouched
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const j = end >= 0 ? end + 2 : n;
      out += source.slice(i, j);
      i = j;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "-" && i + 1 < n && source[i + 1]! >= "0" && source[i + 1]! <= "9")) {
      const prev = i > 0 ? source[i - 1]! : "";
      if (!/[A-Za-z0-9_`]/.test(prev)) {
        const m = TEMPORAL_LIT_RE.exec(source.slice(i));
        if (m) {
          const full = m[0];
          const numStr = m[1]!;
          const typeStr = m[2]!;
          const precStr = m[3];
          let note: string | undefined;
          try {
            const val = BigInt(numStr);
            if (typeStr === "Date" || typeStr === "Date32") {
              note = civilDate(val).text;
            } else if (precStr !== undefined) {
              note = instantISO(val, Number(precStr));
            } else {
              note = instantISO(val, 0);
            }
          } catch {
            note = undefined;
          }
          out += note ? `${full} /* ${note} */` : full;
          i += full.length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

// ---- Provenance, Plan Node, Law, Domain & RMV Formatting --------------------

export function labelForPlanNode(node: PlanNode): string {
  switch (node.kind) {
    case "scan":
      return node.sample ? `scan(${node.table}, sample)` : `scan(${node.table})`;
    case "view":
      return `view(${node.database}.${node.name})`;
    case "inline":
      return `inline(${node.columns.length} cols)`;
    case "rawQuery":
      return "query(...)";
    case "filter":
      return "filter";
    case "project":
      return node.mode === "select" ? "select" : "assign";
    case "aggregate":
      if (node.bucket) return "resample + agg";
      if (node.modifier === "rollup") return "groupBy + withRollup + agg";
      if (node.modifier === "cube") return "groupBy + withCube + agg";
      if (node.keys.length > 0) return "groupBy + agg";
      return "agg";
    case "sort":
      return "sortBy";
    case "limit":
      return "limit";
    case "limitBy":
      return "limitBy";
    case "latestBy":
      return "latestBy";
    case "distinct":
      return "distinct";
    case "drop":
      return "drop";
    case "rename":
      return "rename";
    case "join":
      return `${node.how}Join`;
    case "asofJoin":
      return "asofJoin";
    case "union":
      return "union";
    case "explode":
      return node.outer ? `explode(${node.column}, outer)` : `explode(${node.column})`;
    case "unpivot":
      return `unpivot(${node.columns.join(", ")})`;
    case "annotate":
      return "withRoles";
    case "expect":
      return "expect";
    default: {
      const _exhaustive: never = node;
      return String((_exhaustive as { kind?: unknown }).kind ?? "");
    }
  }
}

export function formatLawText(lawSpec: Law): string {
  const fmtVal = (v: number | bigint | string | boolean): string => (typeof v === "bigint" ? `${v}n` : JSON.stringify(v));
  if (lawSpec.kind === "unique") return `law.unique(${lawSpec.keys.map((k) => JSON.stringify(k)).join(", ")})`;
  if (lawSpec.kind === "notNull") return `law.notNull(${lawSpec.columns.map((c) => JSON.stringify(c)).join(", ")})`;
  if (lawSpec.kind === "between") {
    const opts = [lawSpec.minExclusive ? "minExclusive: true" : "", lawSpec.maxExclusive ? "maxExclusive: true" : ""].filter(Boolean);
    if (lawSpec.min !== undefined && lawSpec.max !== undefined) {
      return `law.between(${JSON.stringify(lawSpec.column)}, ${fmtVal(lawSpec.min)}, ${fmtVal(lawSpec.max)}${opts.length ? `, { ${opts.join(", ")} }` : ""})`;
    }
    const parts = [
      lawSpec.min !== undefined ? `min: ${fmtVal(lawSpec.min)}` : "",
      lawSpec.max !== undefined ? `max: ${fmtVal(lawSpec.max)}` : "",
      ...opts,
    ].filter(Boolean);
    return `law.between(${JSON.stringify(lawSpec.column)}, { ${parts.join(", ")} })`;
  }
  if (lawSpec.kind === "in") return `law.in(${JSON.stringify(lawSpec.column)}, [${lawSpec.values.map(fmtVal).join(", ")}])`;
  if (lawSpec.kind === "matches") return `law.matches(${JSON.stringify(lawSpec.column)}, ${JSON.stringify(lawSpec.pattern)})`;
  const causalOpts: string[] = [`granularity: ${JSON.stringify(lawSpec.granularity)}`];
  if (lawSpec.allowLookahead?.length) {
    causalOpts.push(`allowLookahead: [${lawSpec.allowLookahead.map((c) => JSON.stringify(c)).join(", ")}]`);
  }
  if (lawSpec.recordedAsOf !== undefined) {
    causalOpts.push(`recordedAsOf: ${JSON.stringify(lawSpec.recordedAsOf)}`);
  }
  if (lawSpec.vintagePolicy !== undefined) {
    causalOpts.push(`vintagePolicy: ${JSON.stringify(lawSpec.vintagePolicy)}`);
  }
  return `law.causal({ ${causalOpts.join(", ")} })`;
}

export function formatDurationLabel(duration: Duration): string {
  if (duration.kind === "calendar") {
    if (duration.months % 12 === 0) return `${duration.months / 12}y`;
    if (duration.months % 3 === 0) return `${duration.months / 3}q`;
    return `${duration.months}mo`;
  }
  const ns = BigInt(duration.ns);
  if (ns === 0n) return "0s";
  const units: readonly [bigint, string][] = [
    [604_800_000_000_000n, "w"],
    [86_400_000_000_000n, "d"],
    [3_600_000_000_000n, "h"],
    [60_000_000_000n, "m"],
    [1_000_000_000n, "s"],
    [1_000_000n, "ms"],
    [1_000n, "us"],
  ];
  for (const [unit, suffix] of units) {
    if (ns % unit === 0n) return `${ns / unit}${suffix}`;
  }
  return `${ns}ns`;
}

export function formatClockRole(role: {
  readonly column: string;
  readonly offset?: Duration;
  readonly collapsed?: true;
}): string {
  let out = role.column;
  if (role.offset !== undefined) {
    out += ` + ${formatDurationLabel(role.offset)}`;
  }
  if (role.collapsed) {
    out += " (collapsed)";
  }
  return out;
}

export function formatDomainSummary(domain: Domain): string {
  const parts: string[] = [];
  if (domain.list?.values.length) {
    const vals = domain.list.values
      .slice(0, 6)
      .map((v) => v.value ?? "null")
      .join(", ");
    const tail = domain.list.values.length > 6 ? ` (+${domain.list.values.length - 6})` : "";
    parts.push(`${domain.list.standing}: ${vals}${tail}`);
  }
  if (domain.range && (domain.range.min !== undefined || domain.range.max !== undefined)) {
    const loBracket = domain.range.minExclusive ? "(" : "[";
    const hiBracket = domain.range.maxExclusive ? ")" : "]";
    const lo = domain.range.min ?? "-inf";
    const hi = domain.range.max ?? "+inf";
    parts.push(`${domain.range.standing} range: ${loBracket}${lo}, ${hi}${hiBracket}`);
  }
  if (domain.pattern) {
    parts.push(`${domain.pattern.standing} pattern: /${domain.pattern.regex}/`);
  }
  return parts.length ? parts.join(" · ") : "open";
}

export function formatRmvSourceSummary(rmv: NonNullable<FrameSourceInfo["rmvSourceView"]>): string {
  const parts: string[] = [`rmv ${rmv.database}.${rmv.view}`];
  if (rmv.cadence) parts.push(rmv.cadence);
  if (rmv.append === true) parts.push("append");
  else if (rmv.append === false) parts.push("replace");
  if (rmv.sources?.length) {
    parts.push(`from ${rmv.sources.map((s) => `${s.database}.${s.table}`).join(", ")}`);
  }
  return parts.join(" · ");
}

export function formatFrameSourceSummary(source: FrameSourceInfo): string {
  const kind = source.viewKind
    ? `${source.engine} (${source.viewKind} view)`
    : source.isView
      ? `${source.engine} (view)`
      : source.engine;
  const base = `${source.database}.${source.table} · ${kind}`;
  return source.rmvSourceView ? `${base} · ${formatRmvSourceSummary(source.rmvSourceView)}` : base;
}

