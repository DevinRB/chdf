// Shared pure, browser-safe chdf hover & QuickInfo type simplification helpers.
// Used by both `@chdf/chdf/ts-plugin` (`src/ts-plugin.ts`) and the Playground SPA
// (`demo/src/format.ts`, `demo/src/editor.ts`) so hover behavior never drifts.
// Zero `node:*` imports, zero runtime dependencies, never imported by `src/index.ts`.

const OPS_MIXIN_NAMES = /* @__PURE__ */ new Set([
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

const GEO_KIND_NAMES = /* @__PURE__ */ new Set([
  "Point",
  "Ring",
  "LineString",
  "MultiPoint",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "Geometry",
]);

/** Find the matching `>` for a `<` at `openIdx`, respecting quotes, escapes, and `=>` arrows. */
export function findMatchingAngle(text: string, openIdx: number): number {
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
      // Skip `=>` arrows inside function types.
      if (i > 0 && text[i - 1] === "=") continue;
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split top-level comma-separated generic type arguments respecting quotes and nested delimiters. */
export function splitTypeArgs(inner: string): string[] {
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

/**
 * Replace every balanced `Name<...>` occurrence (including TS-truncated `Name<...` without a closing `>`)
 * using `formatInner`.
 */
export function replaceBalancedGeneric(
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

/** Replace every balanced `Name<...>` occurrence matching `name` using top-level split `args`. */
export function replaceGeneric(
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

/** Strip noisy generic parameter lists on named functions/methods like `select<const K extends ...>(`. */
export function stripMethodTypeParams(text: string): string {
  const re = /(\b[A-Za-z_]\w*)\s*</g;
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingAngle(text, openIdx);
    if (closeIdx < 0) break;
    if (text[closeIdx + 1] === "(" && closeIdx - openIdx >= 6) {
      out += text.slice(pos, m.index + m[1]!.length);
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return out + text.slice(pos);
}

/** Strip noisy generic parameter lists on overloaded call signatures like `{ <F extends FrameLike>(...); }`. */
export function stripCallSigTypeParams(text: string): string {
  const re = /(^|[{;]\s*)</g;
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingAngle(text, openIdx);
    if (closeIdx < 0) break;
    if (text[closeIdx + 1] === "(" && closeIdx - openIdx >= 6) {
      out += text.slice(pos, m.index + m[1]!.length);
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
  }
  return out + text.slice(pos);
}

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

/** Collapse verbose `CoreOps<"row" | "agg", T, N> & ... & SortOps | AggOps<T, N>` intersections. */
function collapseCoreOpsIntersections(
  text: string,
  options?: { readonly includeStringHints?: boolean },
): string {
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

    const cleanedInner = applyNullable(cleanChdfTypeAtoms(rawT, options), rawN);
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

/**
 * Rewrite internal chdf contract type atoms (`ColType`, `TInt`, `TStr`, `TEnum`, `TArray`, `TMap`,
 * `TTuple`, `TFloat`, `TDecimal`, `TBool`, `TDate`, `TTime`, `TUuid`, `TIp`, `TJson`, `TOpaque`,
 * `TAny`, `TInvalid`, `Suggest`) into human-readable ClickHouse type names.
 */
export function cleanChdfTypeAtoms(
  raw: string,
  options?: { readonly includeStringHints?: boolean },
): string {
  const includeHints = options?.includeStringHints ?? false;
  let s = raw.trim();

  s = replaceGeneric(s, "ColType", ([tArg, nArg]) => {
    if (!tArg) return null;
    return applyNullable(cleanChdfTypeAtoms(tArg, options), nArg);
  });

  s = replaceGeneric(s, "TInt", ([width, signed]) => {
    const w = (width ?? "").trim();
    const sgn = (signed ?? "").trim();
    if (!w || w === "IntWidth") {
      return sgn === "false" ? "UInt" : "Int";
    }
    return sgn === "false" ? `UInt${w}` : `Int${w}`;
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
    if (!includeHints || !h || h === "string") return base;
    return `${base} (${summarizeUnion(h)})`;
  });

  s = replaceGeneric(s, "TEnum", ([labels]) => {
    const l = (labels ?? "").trim();
    if (!l || l === "string") return "Enum";
    return `Enum(${includeHints ? summarizeUnion(l) : l.length > 36 ? `${l.slice(0, 33)}…` : l})`;
  });

  s = replaceGeneric(s, "TArray", ([item, itemNull]) => {
    if (!item) return "Array";
    return `Array(${applyNullable(cleanChdfTypeAtoms(item, options), itemNull)})`;
  });

  s = replaceGeneric(s, "TMap", ([k, v, vNull]) => {
    if (!k || !v) return "Map";
    return `Map(${cleanChdfTypeAtoms(k, options)}, ${applyNullable(cleanChdfTypeAtoms(v, options), vNull)})`;
  });

  s = replaceGeneric(s, "TTuple", (args) => {
    const rawItems = args.join(", ").trim();
    if (!rawItems) return "Tuple";
    const stripped = rawItems.replace(/^readonly\s+/, "").replace(/^\[([\s\S]*)\]$/, "$1").trim();
    return stripped ? `Tuple(${cleanChdfTypeAtoms(stripped, options)})` : "Tuple";
  });

  s = replaceGeneric(s, "TGeo", ([kind]) => {
    const k = (kind ?? "").trim().replace(/^["']|["']$/g, "");
    return GEO_KIND_NAMES.has(k) ? k : "Geo";
  });

  s = replaceGeneric(s, "TInvalid", ([msg]) => (msg ? `Invalid(${msg})` : "Invalid"));
  s = replaceGeneric(s, "Suggest", ([hint]) => (hint ? `${summarizeUnion(hint)} | string` : "string"));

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
    .replace(/\bTGeo\b/g, "Geo")
    .replace(/\bTH3Index\b/g, "H3Index")
    .replace(/\bTOpaque\b/g, "Opaque")
    .replace(/\bTAny\b/g, "Any")
    .replace(/\s*\|\s*\(string\s*&\s*\{\}\)/g, " | string");

  return s;
}

const NOMINAL_EXPR_SCALAR: readonly (readonly [name: string, wrapper: "RowExpr" | "AggExpr", atom: string])[] = [
  ["RowFloatExpr", "RowExpr", "Float64"],
  ["RowDecimalExpr", "RowExpr", "Decimal"],
  ["RowBoolExpr", "RowExpr", "Bool"],
  ["RowDateExpr", "RowExpr", "Date"],
  ["RowTimeExpr", "RowExpr", "DateTime"],
  ["AggFloatExpr", "AggExpr", "Float64"],
  ["AggDecimalExpr", "AggExpr", "Decimal"],
  ["AggBoolExpr", "AggExpr", "Bool"],
  ["AggDateExpr", "AggExpr", "Date"],
  ["AggTimeExpr", "AggExpr", "DateTime"],
];

const NOMINAL_EXPR_TYPED: readonly (readonly [name: string, wrapper: "RowExpr" | "AggExpr"])[] = [
  ["RowIntExpr", "RowExpr"],
  ["RowStringExpr", "RowExpr"],
  ["AggIntExpr", "AggExpr"],
  ["AggStringExpr", "AggExpr"],
];

/**
 * Clean verbose TypeScript QuickInfo strings into calm, readable ClickHouse / chdf type
 * signatures (`UInt32`, `Nullable(Float64)`, `Enum(...)`, `RowExpr<...>`, `AggExpr<...>`).
 */
export function cleanTsHoverText(
  raw: string,
  options: { readonly includeStringHints?: boolean } = { includeStringHints: true },
): string {
  if (!raw) return raw;
  let out = collapseCoreOpsIntersections(raw, options);

  for (const [name, wrapper, atom] of NOMINAL_EXPR_SCALAR) {
    out = replaceGeneric(out, name, ([nArg]) => `${wrapper}<${applyNullable(atom, nArg)}>`);
  }
  for (const [name, wrapper] of NOMINAL_EXPR_TYPED) {
    out = replaceGeneric(out, name, ([tArg, nArg]) => {
      if (!tArg) return null;
      return `${wrapper}<${applyNullable(cleanChdfTypeAtoms(tArg, options), nArg)}>`;
    });
  }
  out = replaceGeneric(out, "RowHintedStringExpr", ([hArg, bArg, nArg]) => {
    if (!hArg) return null;
    const strAtom = cleanChdfTypeAtoms(`TStr<${hArg}, ${bArg ?? '""'}>`, options);
    return `RowExpr<${applyNullable(strAtom, nArg)}>`;
  });

  out = replaceGeneric(out, "Val", ([kArg, tArg, nArg]) => {
    if (!kArg || !tArg) return null;
    const k = kArg.trim();
    const inner = applyNullable(cleanChdfTypeAtoms(tArg, options), nArg);
    if (k === '"agg"' || k === "'agg'") return `AggExpr<${inner}>`;
    if (k === '"row"' || k === "'row'") return `RowExpr<${inner}>`;
    return `Expr<${inner}>`;
  });
  out = replaceGeneric(out, "Expr", ([tArg, nArg]) => {
    if (!tArg) return null;
    return `RowExpr<${applyNullable(cleanChdfTypeAtoms(tArg, options), nArg)}>`;
  });
  out = replaceGeneric(out, "Agg", ([tArg, nArg]) => {
    if (!tArg) return null;
    return `AggExpr<${applyNullable(cleanChdfTypeAtoms(tArg, options), nArg)}>`;
  });

  return cleanChdfTypeAtoms(out, options);
}

export type HoverContainerName =
  | "Frame"
  | "LocalFrame"
  | "CatalogTable"
  | "TableHandle"
  | "UnopenedTable"
  | "Table"
  | "SemanticTable"
  | "SemanticModel";

export interface SimplifyTypeOptions {
  /** Strip leading TS declaration prefixes (`const `, `(property) `, `(method) `, `function `). Default false. */
  readonly stripDeclarationPrefix?: boolean;
  /** Replacement text for `SameFrame<...>` generics. Default `"SameFrame"`. */
  readonly sameFrameLabel?: string;
  /** Optional custom labels for structural container types (e.g. inline schema cards in ts-plugin). */
  readonly containerLabels?: Readonly<Partial<Record<HoverContainerName, string>>>;
  /** Maximum output length before token-boundary ellipsis truncation. Default 400. */
  readonly maxLength?: number;
}

/**
 * Collapse verbose chdf container/pack generics, unwrap `RowExpr`/`AggExpr`/`Expr`/`NoInfer`,
 * strip noisy method and call-signature type parameter lists, and truncate cleanly on token boundaries.
 */
export function simplifyChdfTypeDisplay(
  cleanedDisplay: string,
  options?: SimplifyTypeOptions,
): string {
  const maxLength = options?.maxLength ?? 400;
  const sameFrameLabel = options?.sameFrameLabel ?? "SameFrame";
  const labels = options?.containerLabels;

  let s = cleanedDisplay.replace(/\s+/g, " ").trim();
  if (!s) return "";

  if (options?.stripDeclarationPrefix) {
    s = s
      .replace(/^\((?:property|parameter|local var|var|const|let)\)\s+/, "")
      .replace(/^\(method\)\s+/, "")
      .replace(/^(?:const|var|let|function)\s+/, "");
  }

  s = replaceBalancedGeneric(s, "RowExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "AggExpr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "Expr", (inner) => inner.trim());
  s = replaceBalancedGeneric(s, "NoInfer", (inner) => inner.trim());

  s = replaceBalancedGeneric(s, "SameFrame", () => sameFrameLabel);
  s = replaceBalancedGeneric(s, "FrameLike", () => "FrameLike");
  s = replaceBalancedGeneric(s, "FrameFn", () => "FrameFn");
  s = replaceBalancedGeneric(s, "SchemaOfFrame", () => "Schema");
  s = replaceBalancedGeneric(s, "PackAggSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "PackAssign", () => "Schema");
  s = replaceBalancedGeneric(s, "PackSingleFloat", () => "Schema");
  s = replaceBalancedGeneric(s, "PackFloatFields", () => "Schema");
  s = replaceBalancedGeneric(s, "PackSolverSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "PackAsofSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "SchemaOfSpec", () => "Schema");
  s = replaceBalancedGeneric(s, "InferredInlineSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "SummarizedSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "RollupSchema", () => "Schema");
  s = replaceBalancedGeneric(s, "InferOverlaySemantics", () => "Semantics");
  s = replaceBalancedGeneric(s, "ResolveModelSemantics", () => "Semantics");
  s = replaceBalancedGeneric(s, "MergeSemantics", () => "Semantics");

  s = replaceBalancedGeneric(s, "Frame", () => labels?.Frame ?? "Frame");
  s = replaceBalancedGeneric(s, "LocalFrame", () => labels?.LocalFrame ?? "LocalFrame");
  s = replaceBalancedGeneric(s, "CatalogTable", () => labels?.CatalogTable ?? "Table");
  s = replaceBalancedGeneric(s, "TableHandle", () => labels?.TableHandle ?? "TableHandle");
  s = replaceBalancedGeneric(s, "UnopenedTable", () => labels?.UnopenedTable ?? "UnopenedTable");
  s = replaceBalancedGeneric(s, "Table", () => labels?.Table ?? "Table");
  s = replaceBalancedGeneric(s, "SemanticTable", () => labels?.SemanticTable ?? "SemanticTable");
  s = replaceBalancedGeneric(s, "SemanticModel", () => labels?.SemanticModel ?? "SemanticModel");
  s = replaceBalancedGeneric(s, "ModelOverlay", () => "ModelOverlay");
  s = replaceBalancedGeneric(s, "CatalogOfFrames", () => "Catalog");
  s = replaceBalancedGeneric(s, "Catalog", () => "Catalog");
  s = replaceBalancedGeneric(s, "Connection", () => "Connection");
  s = replaceBalancedGeneric(s, "ModelRowOf", () => "Row");
  s = replaceBalancedGeneric(s, "RowOf", () => "Row");

  s = stripMethodTypeParams(s);
  s = stripCallSigTypeParams(s);

  if (s.length > maxLength) {
    const cut = s.slice(0, Math.max(1, maxLength - 3));
    const boundary = Math.max(cut.lastIndexOf(", "), cut.lastIndexOf(" | "), cut.lastIndexOf(" "));
    const minBoundary = Math.floor(maxLength * 0.75);
    s = `${(boundary >= minBoundary ? cut.slice(0, boundary) : cut).trimEnd()}…`;
  }
  return s;
}

/**
 * Simplify a cleaned TypeScript QuickInfo display string into a concise, human-legible
 * signature for quiet Playground / Monaco hovers (strips TS declaration prefixes and collapses
 * `SameFrame<...>` to `Frame`).
 */
export function simplifyTypeSignature(cleanedDisplay: string, maxLength = 400): string {
  return simplifyChdfTypeDisplay(cleanedDisplay, {
    stripDeclarationPrefix: true,
    sameFrameLabel: "Frame",
    maxLength,
  });
}

export interface GuideDocCandidate {
  readonly category: string;
  readonly summary: string;
  readonly example?: string;
}

/**
 * Disambiguate `chdf/guide` `lookupDoc()` results for a hovered symbol using its raw TS display text
 * (never attaching function docs onto catalog tables or semantic model/table handles).
 */
export function pickGuideDoc<D extends GuideDocCandidate>(
  symbolName: string,
  rawDisplay: string,
  lookup: (name: string) => readonly D[],
): D | null {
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
    /^(?:str|dt|arr|bytes|map|geo|cols|t|ts|exact|law|build|fn|aggFn|param|qf|macro|futures|otel|analytics|genai|ops)\./.test(symbolName) ||
    /\b(geo|cols|ts|exact|law|build|fn|aggFn|t|param|qf|macro|futures|otel|analytics|genai|ops)\b/.test(symbolName);
  if (!looksCallable) return null;

  const hits = lookup(symbolName);
  if (!hits.length) return null;
  if (hits.length === 1) return hits[0]!;

  if (/\b(?:Frame|LocalFrame)</.test(rawDisplay) || /\(method\)\s+(?:Frame|LocalFrame)\b/.test(rawDisplay)) {
    return hits.find((h) => h.category === "verb" || h.category === "terminal") ?? hits[0]!;
  }
  if (/\b(?:CoreOps|OrderOps|NumericOps|FloatOps|BoolOps|CommonKernels|OrderKernels|NumericKernels|BoolKernels|StringKernels|AggOps|TimeAccessors|RowIntExpr|RowFloatExpr|RowDecimalExpr|RowBoolExpr|RowStringExpr|RowHintedStringExpr|RowDateExpr|RowTimeExpr|AggIntExpr|AggFloatExpr|AggDecimalExpr|AggBoolExpr|AggStringExpr|AggDateExpr|AggTimeExpr)\b/.test(rawDisplay)) {
    return hits.find((h) => h.category === "operator") ?? hits[0]!;
  }
  if (/\b(?:StringAccessors|DateAccessors|ArrayAccessors|MapAccessors|BytesAccessors|JsonAccessors|TupleAccessors)\b/.test(rawDisplay) || symbolName.includes(".")) {
    return hits.find((h) => h.category === "builtin" || h.category === "helper" || h.category === "pack") ?? hits[0]!;
  }
  return hits.find((h) => h.category === "constructor" || h.category === "helper" || h.category === "pack") ?? hits[0]!;
}
