// Monaco TypeScript editor integration for the chdf interactive playground:
// - Relative worker URLs (works at `/`, `/chdf/`, and `standalone.html` via existing shim)
// - Full chdf + Playground catalog IntelliSense via EXTRA_LIBS + ambient env.d.ts
// - Custom human-legible QuickInfo hover provider using cleanTsHoverText()
// - Fast synchronous TS stripper + async Monaco TS worker emit transpiler
// - Understated paper/ink light & dark themes

import * as monaco from "monaco-editor";
import { cleanTsHoverText } from "./format.ts";
import { EXTRA_LIBS } from "./generated-libs.ts";

// ---- Monaco worker environment ----------------------------------------------

interface StandaloneWorkersGlobal {
  readonly editor?: string;
  readonly ts?: string;
}

const g = globalThis as {
  MonacoEnvironment?: monaco.Environment;
  __CHDF_STANDALONE_WORKERS__?: StandaloneWorkersGlobal;
};

function ensureMonacoEnvironment(): void {
  if (g.MonacoEnvironment) return;

  if (typeof window !== "undefined" && window.location.protocol === "file:" && g.__CHDF_STANDALONE_WORKERS__) {
    const workers = g.__CHDF_STANDALONE_WORKERS__;
    g.MonacoEnvironment = {
      getWorker(_id: string, label: string): Worker {
        const src = label === "typescript" || label === "javascript" ? workers.ts ?? "" : workers.editor ?? "";
        return new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      },
    };
    return;
  }

  g.MonacoEnvironment = {
    getWorkerUrl(_id: string, label: string): string {
      const rel = label === "typescript" || label === "javascript" ? "./assets/ts.worker.js" : "./assets/editor.worker.js";
      return new URL(rel, window.location.href).href;
    },
  };
}

// ---- Ambient sandbox globals (matches demo/src/sandbox.ts 1:1) --------------

export const SANDBOX_ENV_DTS = `import type {
  AnyFrame,
  Catalog,
  CatalogOfFrames,
  CatalogTypes,
  Connection,
  ModelOverlay,
  SemanticCatalogTypes,
  SemanticModel,
  TypeSpecs,
  ParamBuilder,
  FnNamespace,
  AggFnNamespace,
  count as _count,
  desc as _desc,
  asc as _asc,
  lit as _lit,
  ago as _ago,
  when as _when,
  law as _law,
  expr as _expr,
  where as _where,
  rowNumber as _rowNumber,
  rank as _rank,
  denseRank as _denseRank,
  sql as _sql,
  tableRef as _tableRef,
  catalog as _catalog,
  canonicalize as _canonicalize,
  planHash as _planHash,
  loadPlan as _loadPlan,
  rolesOf as _rolesOf,
  ts as _ts,
  exact as _exact,
  toLocal as _toLocal,
  summarize as _summarize,
  rollup as _rollup,
  validateRequest as _validateRequest,
  fromRequest as _fromRequest,
  toSource as _toSource,
  parseSource as _parseSource,
} from "chdf";
import type { seal as _seal } from "chdf/seal";
import type { Playground } from "./playground.catalog";

interface _CreateModelFn {
  <C extends CatalogTypes = CatalogTypes, Sem extends SemanticCatalogTypes = SemanticCatalogTypes>(
    source: Catalog<C>,
    overlay?: ModelOverlay<NoInfer<C>>,
  ): SemanticModel<C, Sem>;
  <M extends Readonly<Record<string, Readonly<Record<string, AnyFrame>>>>, Sem extends SemanticCatalogTypes = SemanticCatalogTypes>(
    source: M,
    overlay?: ModelOverlay<NoInfer<CatalogOfFrames<M>>>,
  ): SemanticModel<CatalogOfFrames<M>, Sem>;
}

declare global {
  /** Connected or offline playground Connection over the curated ClickHouse Playground catalog. */
  const conn: Connection<Playground>;
  /** Frozen table namespace: \`db.default.uk_price_paid\`, \`db.default.github_events\`, \`db.default.stock\`, \`db.default.hackernews\`, \`db.default.hackernews_history\`. */
  const db: Connection<Playground>["db"];
  /** ClickHouse type descriptors (\`t.String\`, \`t.DateTime("UTC")\`, \`t.Decimal(9, 3)\`, ...). */
  const t: TypeSpecs;
  /** Typed query parameter builder (\`param("repo", t.String)\`, \`param.optional(...)\`). */
  const param: ParamBuilder;
  const count: typeof _count;
  const desc: typeof _desc;
  const asc: typeof _asc;
  const lit: typeof _lit;
  const ago: typeof _ago;
  const when: typeof _when;
  /** Declarative frame laws (\`law.unique(...)\`, \`law.notNull(...)\`, \`law.causal()\`) checked via \`.expect(...)\`. */
  const law: typeof _law;
  const expr: typeof _expr;
  const where: typeof _where;
  const rowNumber: typeof _rowNumber;
  const rank: typeof _rank;
  const denseRank: typeof _denseRank;
  const fn: FnNamespace;
  const aggFn: AggFnNamespace;
  const sql: typeof _sql;
  const tableRef: typeof _tableRef;
  const catalog: typeof _catalog;
  /** Canonical UTF-8 JSON serializer for a chdf Plan (\`toIR()\`). */
  const canonicalize: typeof _canonicalize;
  /** Deterministic 128-bit Merkle fingerprint of a canonical chdf Plan. */
  const planHash: typeof _planHash;
  /** Validate untrusted JSON into a branded chdf Plan (\`{ mode: "safe" }\`). */
  const loadPlan: typeof _loadPlan;
  const rolesOf: typeof _rolesOf;
  /** Time-series helpers (\`ts.rollingStats\`, \`ts.ohlcv\`, \`ts.returns\`, \`ts.zscore\`, \`ts.vwap\`, \`ts.lagFeatures\`). */
  const ts: typeof _ts;
  /** Overflow-free exact Int256 statistics (\`exact.std\`, \`exact.var\`, \`exact.cov\`, \`exact.wavg\`). */
  const exact: typeof _exact;
  /** Zero-network local execution over a fetched Table. */
  const toLocal: typeof _toLocal;
  /** Build a declarative semantic model with governed measures, dimensions, and m:1 relations. */
  const createModel: _CreateModelFn;
  const defineModel: _CreateModelFn;
  /** Expand a declarative summary over a Frame or SemanticTable. */
  const summarize: typeof _summarize;
  /** Role-driven safe roll-up re-aggregating ratios as Σnum/Σden. */
  const rollup: typeof _rollup;
  /** Validate an untrusted JSON AnalyticalRequest against a SemanticModel and RequestPolicy. */
  const validateRequest: typeof _validateRequest;
  /** Validate and expand a governed JSON AnalyticalRequest into a core chdf Frame. */
  const fromRequest: typeof _fromRequest;
  /** Seal named frames into a SHA-256 manifest and server artifact (\`chdf/seal\`). */
  const seal: typeof _seal;
  const toSource: typeof _toSource;
  const parseSource: typeof _parseSource;
}

export {};
`;

// ---- Themes (Tufte archival paper light + Slate-Obsidian dark) --------------

let monacoInitialized = false;

function definePlaygroundThemes(): void {
  monaco.editor.defineTheme("chdf-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "78746b", fontStyle: "italic" },
      { token: "keyword", foreground: "265378", fontStyle: "bold" },
      { token: "string", foreground: "22665b" },
      { token: "number", foreground: "8f451d" },
      { token: "type", foreground: "5e3b8c" },
      { token: "type.identifier", foreground: "5e3b8c" },
      { token: "identifier", foreground: "1a1917" },
      { token: "delimiter", foreground: "5c5850" },
      { token: "operator", foreground: "1f4769" },
    ],
    colors: {
      "editor.background": "#fbfaf7",
      "editor.foreground": "#1a1917",
      "editor.lineHighlightBackground": "#f2efe8",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#dce6f0",
      "editor.inactiveSelectionBackground": "#e9eff5",
      "editorLineNumber.foreground": "#9a9488",
      "editorLineNumber.activeForeground": "#4b4842",
      "editorCursor.foreground": "#1a1917",
      "editorIndentGuide.background1": "#ece8df",
      "editorIndentGuide.activeBackground1": "#cfc9bc",
      "editorGutter.background": "#fbfaf7",
      "editorWidget.background": "#fbfaf7",
      "editorWidget.border": "#c9c2b5",
      "editorSuggestWidget.background": "#fbfaf7",
      "editorSuggestWidget.border": "#c9c2b5",
      "editorSuggestWidget.foreground": "#1a1917",
      "editorSuggestWidget.selectedBackground": "#edf2f6",
      "editorSuggestWidget.selectedForeground": "#1a1917",
      "editorSuggestWidget.selectedIconForeground": "#1a1917",
      "editorSuggestWidget.highlightForeground": "#1f4769",
      "editorSuggestWidget.focusHighlightForeground": "#1f4769",
      "editorHoverWidget.background": "#fbfaf7",
      "editorHoverWidget.border": "#c9c2b5",
      "editorHoverWidget.foreground": "#1a1917",
      "scrollbarSlider.background": "#c9c2b580",
      "scrollbarSlider.hoverBackground": "#9a948899",
    },
  });

  monaco.editor.defineTheme("chdf-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "7a8291", fontStyle: "italic" },
      { token: "keyword", foreground: "8bbbe6", fontStyle: "bold" },
      { token: "string", foreground: "6ec4b4" },
      { token: "number", foreground: "dfa072" },
      { token: "type", foreground: "b79ee6" },
      { token: "type.identifier", foreground: "b79ee6" },
      { token: "identifier", foreground: "e5e2da" },
      { token: "delimiter", foreground: "9aa2b0" },
      { token: "operator", foreground: "c8c5bc" },
    ],
    colors: {
      "editor.background": "#13161b",
      "editor.foreground": "#e5e2da",
      "editor.lineHighlightBackground": "#191d24",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#243242",
      "editor.inactiveSelectionBackground": "#1c2430",
      "editorLineNumber.foreground": "#586070",
      "editorLineNumber.activeForeground": "#a5acb8",
      "editorCursor.foreground": "#e5e2da",
      "editorIndentGuide.background1": "#1f242d",
      "editorIndentGuide.activeBackground1": "#373e4b",
      "editorGutter.background": "#13161b",
      "editorWidget.background": "#161a21",
      "editorWidget.border": "#373e4b",
      "editorSuggestWidget.background": "#161a21",
      "editorSuggestWidget.border": "#373e4b",
      "editorSuggestWidget.foreground": "#e5e2da",
      "editorSuggestWidget.selectedBackground": "#1e2a38",
      "editorSuggestWidget.selectedForeground": "#f2efe8",
      "editorSuggestWidget.selectedIconForeground": "#f2efe8",
      "editorSuggestWidget.highlightForeground": "#8bbbe6",
      "editorSuggestWidget.focusHighlightForeground": "#8bbbe6",
      "editorHoverWidget.background": "#161a21",
      "editorHoverWidget.border": "#373e4b",
      "editorHoverWidget.foreground": "#e5e2da",
      "scrollbarSlider.background": "#373e4b80",
      "scrollbarSlider.hoverBackground": "#58607099",
    },
  });
}

// ---- Human-legible QuickInfo hover provider ---------------------------------

interface TsSymbolDisplayPart {
  readonly text: string;
  readonly kind?: string;
}

interface TsJSDocTagInfo {
  readonly name: string;
  readonly text?: string | readonly TsSymbolDisplayPart[];
}

interface TsQuickInfo {
  readonly textSpan: { readonly start: number; readonly length: number };
  readonly displayParts?: readonly TsSymbolDisplayPart[];
  readonly documentation?: readonly TsSymbolDisplayPart[];
  readonly tags?: readonly TsJSDocTagInfo[];
}

function partsToString(parts: readonly TsSymbolDisplayPart[] | undefined): string {
  if (!parts || parts.length === 0) return "";
  return parts.map((p) => p.text).join("");
}

function formatTagInfo(tag: TsJSDocTagInfo): string {
  const body = typeof tag.text === "string" ? tag.text : partsToString(tag.text);
  return body ? `*@${tag.name}* — ${body}` : `*@${tag.name}*`;
}

function registerCleanHoverProvider(): void {
  monaco.languages.registerHoverProvider("typescript", {
    async provideHover(model, position): Promise<monaco.languages.Hover | null> {
      try {
        const getWorker = await monaco.typescript.getTypeScriptWorker();
        const worker = await getWorker(model.uri);
        if (model.isDisposed()) return null;
        const offset = model.getOffsetAt(position);
        const info = (await worker.getQuickInfoAtPosition(model.uri.toString(), offset)) as TsQuickInfo | undefined;
        if (!info || model.isDisposed()) return null;

        const rawDisplay = partsToString(info.displayParts);
        const cleanedDisplay = cleanTsHoverText(rawDisplay).trim();
        const docText = partsToString(info.documentation).trim();
        const tagsText = info.tags?.length ? info.tags.map(formatTagInfo).join("\n\n") : "";

        const contents: monaco.IMarkdownString[] = [];
        if (cleanedDisplay) {
          contents.push({ value: `\`\`\`typescript\n${cleanedDisplay}\n\`\`\`` });
        }
        const docParts = [docText, tagsText].filter(Boolean).join("\n\n");
        if (docParts) {
          contents.push({ value: docParts });
        }
        if (contents.length === 0) return null;

        const startPos = model.getPositionAt(info.textSpan.start);
        const endPos = model.getPositionAt(info.textSpan.start + info.textSpan.length);
        return {
          range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
          contents,
        };
      } catch {
        return null;
      }
    },
  });
}

interface TsCompletionEntry {
  readonly name: string;
  readonly kind: string;
  readonly kindModifiers?: string;
  readonly sortText?: string;
  readonly insertText?: string;
  readonly replacementSpan?: { readonly start: number; readonly length: number };
}

interface TsCompletionInfo {
  readonly isGlobalCompletion?: boolean;
  readonly isMemberCompletion?: boolean;
  readonly entries: readonly TsCompletionEntry[];
}

interface TsCompletionEntryDetails {
  readonly name: string;
  readonly kind: string;
  readonly displayParts?: readonly TsSymbolDisplayPart[];
  readonly documentation?: readonly TsSymbolDisplayPart[];
  readonly tags?: readonly TsJSDocTagInfo[];
}

interface CleanCompletionItem extends monaco.languages.CompletionItem {
  readonly _chdfUri?: monaco.Uri;
  readonly _chdfOffset?: number;
  readonly _chdfEntryName?: string;
}

const CHDF_SANDBOX_GLOBALS = new Set<string>([
  "db",
  "conn",
  "t",
  "param",
  "count",
  "desc",
  "asc",
  "lit",
  "ago",
  "when",
  "law",
  "expr",
  "where",
  "rowNumber",
  "rank",
  "denseRank",
  "fn",
  "aggFn",
  "sql",
  "tableRef",
  "catalog",
  "canonicalize",
  "planHash",
  "loadPlan",
  "rolesOf",
  "ts",
  "exact",
  "toLocal",
  "createModel",
  "defineModel",
  "summarize",
  "rollup",
  "validateRequest",
  "fromRequest",
  "seal",
  "toSource",
  "parseSource",
]);

const NOISY_ES_GLOBALS = new Set<string>([
  "AggregateError",
  "ArrayBuffer",
  "Atomics",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
  "EvalError",
  "FinalizationRegistry",
  "Float32Array",
  "Float64Array",
  "Function",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Intl",
  "Proxy",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "SharedArrayBuffer",
  "Symbol",
  "SyntaxError",
  "TypeError",
  "URIError",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "WeakMap",
  "WeakRef",
  "WeakSet",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "eval",
  "globalThis",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "unescape",
]);

function isQuotedLiteralName(name: string): boolean {
  return (
    name.length >= 2 &&
    ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'")))
  );
}

function getStringLiteralContext(
  lineText: string,
  column: number,
): { readonly quote: '"' | "'"; readonly startCol: number; readonly endCol: number } | null {
  const prefix = lineText.slice(0, column - 1);
  let quote: '"' | "'" | null = null;
  let startCol = 1;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === "/" && prefix[i + 1] === "/") return null;
      if (ch === '"' || ch === "'") {
        quote = ch;
        startCol = i + 2; // 1-based column immediately after opening quote
      }
    }
  }
  if (!quote) return null;

  // Scan forward for the matching closing quote on the same line so replacing inside `"old"` stays clean.
  let endCol = column;
  for (let i = column - 1; i < lineText.length; i++) {
    const ch = lineText[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) {
      endCol = i + 1; // 1-based column right before closing quote
      break;
    }
  }
  return { quote, startCol, endCol };
}

function convertTsCompletionKind(kind: string): monaco.languages.CompletionItemKind {
  switch (kind) {
    case "primitive type":
    case "keyword":
      return monaco.languages.CompletionItemKind.Keyword;
    case "var":
    case "let":
    case "const":
    case "local var":
    case "parameter":
      return monaco.languages.CompletionItemKind.Variable;
    case "property":
    case "getter":
    case "setter":
      return monaco.languages.CompletionItemKind.Field;
    case "function":
    case "local function":
    case "method":
    case "construct":
    case "call":
    case "index":
      return monaco.languages.CompletionItemKind.Method;
    case "enum":
    case "enum member":
      return monaco.languages.CompletionItemKind.Enum;
    case "string":
      return monaco.languages.CompletionItemKind.Value;
    case "module":
    case "external module name":
      return monaco.languages.CompletionItemKind.Module;
    case "class":
      return monaco.languages.CompletionItemKind.Class;
    case "interface":
    case "type":
      return monaco.languages.CompletionItemKind.Interface;
    default:
      return monaco.languages.CompletionItemKind.Property;
  }
}

function cleanCompletionDetail(rawDisplay: string, entryName: string): string {
  const cleaned = cleanTsHoverText(rawDisplay).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // Strip verbose TS prefix like `(property) price: ` or `(parameter) r: ` for concise inline display.
  let concise = cleaned
    .replace(/^\((?:property|parameter|local var|var|const|let)\)\s+[^:]+:\s*/, "")
    .replace(/^\(method\)\s+/, "");
  // Collapse huge `Frame<{ ... }>.method(` receiver schemas into `Frame.method(` for single-line clarity.
  concise = concise.replace(/^Frame<\{[\s\S]*?\}>\./, "Frame.");
  concise = concise.replace(/^CatalogTable<\{[\s\S]*?\}>$/, `CatalogTable<${entryName}>`);
  if (concise.length > 110) {
    concise = `${concise.slice(0, 107)}…`;
  }
  return concise;
}

function registerCleanCompletionProvider(): void {
  monaco.languages.registerCompletionItemProvider("typescript", {
    triggerCharacters: [".", '"', "'", "(", "["],

    async provideCompletionItems(
      model,
      position,
      context,
    ): Promise<monaco.languages.CompletionList | null> {
      try {
        const getWorker = await monaco.typescript.getTypeScriptWorker();
        const worker = await getWorker(model.uri);
        if (model.isDisposed()) return null;

        const offset = model.getOffsetAt(position);
        const info = (await worker.getCompletionsAtPosition(
          model.uri.toString(),
          offset,
        )) as TsCompletionInfo | undefined;
        if (!info || !info.entries?.length || model.isDisposed()) {
          return { suggestions: [] };
        }

        const lineText = model.getLineContent(position.lineNumber);
        const strCtx = getStringLiteralContext(lineText, position.column);
        const wordInfo = model.getWordUntilPosition(position);
        const wordRange = new monaco.Range(
          position.lineNumber,
          wordInfo.startColumn,
          position.lineNumber,
          wordInfo.endColumn,
        );
        const stringRange = strCtx
          ? new monaco.Range(position.lineNumber, strCtx.startCol, position.lineNumber, strCtx.endCol)
          : null;

        const isBracketTrigger = context.triggerCharacter === "(" || context.triggerCharacter === "[";
        const isQuoteTrigger = context.triggerCharacter === '"' || context.triggerCharacter === "'";
        const isGlobal = Boolean(info.isGlobalCompletion) && !info.isMemberCompletion;

        const suggestions: CleanCompletionItem[] = [];
        for (const entry of info.entries) {
          const isLiteral = entry.kind === "string" || isQuotedLiteralName(entry.name);

          // On `(` or `[` auto-trigger, only show typed string-literal candidates (columns, Enum values)
          // so numeric/predicate calls like `limit(` or `r.price.gt(` stay uncluttered.
          if (isBracketTrigger && !isLiteral) continue;

          // Inside a string literal (`"..."` / `'...'`), never fall back to global JS identifiers.
          if ((strCtx || isQuoteTrigger) && isGlobal && !isLiteral) continue;

          // Drop noisy ES2022 runtime globals (AggregateError, Atomics, DataView, ...) from global scope.
          if (isGlobal && NOISY_ES_GLOBALS.has(entry.name)) continue;

          // Compute exact replacement span.
          let range: monaco.IRange = wordRange;
          if (entry.replacementSpan) {
            const p1 = model.getPositionAt(entry.replacementSpan.start);
            const p2 = model.getPositionAt(entry.replacementSpan.start + entry.replacementSpan.length);
            range = new monaco.Range(p1.lineNumber, p1.column, p2.lineNumber, p2.column);
          } else if (stringRange) {
            range = stringRange;
          }

          // Prioritize string literals, local parameters (`r`), primary handles (`db`, `conn`), and chdf globals ahead of JS globals.
          let sortPrefix = "5";
          if (isLiteral) {
            sortPrefix = "0";
          } else if (isGlobal) {
            if (
              entry.kind === "parameter" ||
              entry.kind === "local var" ||
              entry.kind === "local function"
            ) {
              sortPrefix = "1";
            } else if (entry.name === "db" || entry.name === "conn") {
              sortPrefix = "2";
            } else if (CHDF_SANDBOX_GLOBALS.has(entry.name)) {
              sortPrefix = "3";
            } else if (entry.kind === "keyword") {
              sortPrefix = "4";
            } else {
              sortPrefix = "6";
            }
          }

          const tags: monaco.languages.CompletionItemTag[] = [];
          if (entry.kindModifiers?.includes("deprecated")) {
            tags.push(monaco.languages.CompletionItemTag.Deprecated);
          }

          suggestions.push({
            label: entry.name,
            insertText: entry.insertText ?? entry.name,
            kind: convertTsCompletionKind(entry.kind),
            sortText: `${sortPrefix}_${entry.sortText ?? "11"}_${entry.name}`,
            range,
            ...(tags.length ? { tags } : {}),
            _chdfUri: model.uri,
            _chdfOffset: offset,
            _chdfEntryName: entry.name,
          });
        }

        return { suggestions };
      } catch {
        return { suggestions: [] };
      }
    },

    async resolveCompletionItem(item): Promise<monaco.languages.CompletionItem> {
      const cleanItem = item as CleanCompletionItem;
      if (!cleanItem._chdfUri || cleanItem._chdfOffset === undefined || !cleanItem._chdfEntryName) {
        return item;
      }
      try {
        const getWorker = await monaco.typescript.getTypeScriptWorker();
        const worker = await getWorker(cleanItem._chdfUri);
        const details = (await worker.getCompletionEntryDetails(
          cleanItem._chdfUri.toString(),
          cleanItem._chdfOffset,
          cleanItem._chdfEntryName,
        )) as TsCompletionEntryDetails | undefined;
        if (!details) return item;

        const rawDisplay = partsToString(details.displayParts);
        const cleanedFull = cleanTsHoverText(rawDisplay).trim();
        const detail = cleanCompletionDetail(rawDisplay, details.name);
        const docText = partsToString(details.documentation).trim();
        const tagsText = details.tags?.length ? details.tags.map(formatTagInfo).join("\n\n") : "";
        const docSections: string[] = [];
        if (cleanedFull && cleanedFull !== details.name) {
          docSections.push(`\`\`\`typescript\n${cleanedFull}\n\`\`\``);
        }
        if (docText) docSections.push(docText);
        if (tagsText) docSections.push(tagsText);

        return {
          ...item,
          detail: detail || undefined,
          ...(docSections.length ? { documentation: { value: docSections.join("\n\n") } } : {}),
        };
      } catch {
        return item;
      }
    },
  });
}

function initMonacoOnce(): void {
  if (monacoInitialized) return;
  monacoInitialized = true;
  ensureMonacoEnvironment();
  definePlaygroundThemes();

  const tsDefaults = monaco.typescript.typescriptDefaults;
  tsDefaults.setEagerModelSync(true);
  tsDefaults.setCompilerOptions({
    target: monaco.typescript.ScriptTarget.ESNext,
    module: monaco.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
    strict: true,
    allowNonTsExtensions: true,
    noEmit: false,
    lib: ["es2022"],
    noUnusedLocals: false,
    noUnusedParameters: false,
  });
  tsDefaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    // Permit top-level `await` in Scratchpad snippets without forcing `export {}`
    diagnosticCodesToIgnore: [1375, 1378],
  });
  // Replace raw built-in completions & hover with our clean chdf providers
  tsDefaults.setModeConfiguration({
    completionItems: false,
    hovers: false,
    documentSymbols: true,
    definitions: true,
    references: true,
    documentHighlights: true,
    rename: true,
    diagnostics: true,
    documentRangeFormattingEdits: true,
    signatureHelp: true,
    onTypeFormattingEdits: true,
    codeActions: true,
    inlayHints: false,
  });

  for (const [uri, content] of Object.entries(EXTRA_LIBS)) {
    tsDefaults.addExtraLib(content, uri);
  }
  tsDefaults.addExtraLib(SANDBOX_ENV_DTS, "file:///env.d.ts");

  registerCleanCompletionProvider();
  registerCleanHoverProvider();
}

// ---- Synchronous TS fallback stripper + Monaco worker transpiler ------------

/**
 * Fast synchronous TypeScript eraser for immediate <1 ms offline compilation while
 * Monaco's TypeScript worker warms up. Most chdf chains are already valid JS; this
 * strips common scratchpad annotations (`as const`, `as Type`, `satisfies Type`,
 * `import type`, simple `const x: Type =`, and arrow parameter annotations) safely
 * while skipping string literals and comments.
 */
export function stripSimpleTs(code: string): string {
  // Fast path: if there are no TS-only keywords/annotations beyond plain chdf JS, return immediately.
  if (!/\b(?:import\s+type|interface\s+|type\s+[A-Z]|as\s+|satisfies\s+)\b|:\s*[A-Z][A-Za-z0-9_<>\[\]|&\s]*[=,)]/.test(code)) {
    return code;
  }

  let out = "";
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i]!;
    // Preserve strings verbatim
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += code.slice(i, j);
      i = j;
      continue;
    }
    // Preserve line comments verbatim
    if (ch === "/" && code[i + 1] === "/") {
      let j = i + 2;
      while (j < n && code[j] !== "\n") j++;
      out += code.slice(i, j);
      i = j;
      continue;
    }
    // Preserve block comments verbatim
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const j = end >= 0 ? end + 2 : n;
      out += code.slice(i, j);
      i = j;
      continue;
    }

    const slice = code.slice(i);

    // Strip `import type ...;`
    const importTypeMatch = /^import\s+type\b[^;\n]*;?\s*/.exec(slice);
    if (importTypeMatch) {
      i += importTypeMatch[0].length;
      continue;
    }

    // Strip `as const` / `as TypeName` / `satisfies TypeName`
    const asMatch = /^(?:\s+(?:as|satisfies)\s+)(?:const\b|[A-Za-z_$][\w$.]*(?:<[^()=;,\n]*>)?(?:\[\])*)/.exec(slice);
    if (asMatch && out.length > 0 && /[A-Za-z0-9_$)\]"'`]$/.test(out)) {
      i += asMatch[0].length;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/** Transpile TypeScript to JavaScript using Monaco's TS worker, with synchronous fallback. */
export async function transpileTs(code: string, modelUri?: monaco.Uri): Promise<string> {
  if (!modelUri) return stripSimpleTs(code);
  try {
    const getWorker = await monaco.typescript.getTypeScriptWorker();
    const worker = await getWorker(modelUri);
    const emit = await worker.getEmitOutput(modelUri.toString());
    const jsFile = emit.outputFiles.find((f) => f.name.endsWith(".js"));
    if (jsFile && typeof jsFile.text === "string" && jsFile.text.trim().length > 0) {
      return jsFile.text;
    }
  } catch {
    // Fall back to synchronous stripper if worker is still starting
  }
  return stripSimpleTs(code);
}

// ---- Public Editor Wrapper --------------------------------------------------

export interface EditorDiagnostic {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly rawMessage: string;
  readonly startLineNumber: number;
  readonly startColumn: number;
  readonly endLineNumber: number;
  readonly endColumn: number;
  readonly code?: string;
}

export interface CreateEditorOptions {
  readonly initialValue: string;
  readonly theme: "light" | "dark";
  readonly onChange: (code: string) => void;
  readonly onRun: () => void;
  readonly onDiagnostics?: (diagnostics: readonly EditorDiagnostic[]) => void;
}

export interface PlaygroundEditor {
  getValue(): string;
  setValue(code: string): void;
  insertText(text: string): void;
  focus(): void;
  setCursor(line: number, column: number): void;
  revealPosition(line: number, column: number): void;
  triggerSuggest(): void;
  setTheme(theme: "light" | "dark"): void;
  layout(): void;
  getDiagnostics(): readonly EditorDiagnostic[];
  validateCurrent(): Promise<readonly EditorDiagnostic[]>;
  transpileSync(code?: string): string;
  transpileCurrent(): Promise<string>;
  getModel(): monaco.editor.ITextModel;
  getRawEditor(): monaco.editor.IStandaloneCodeEditor;
  dispose(): void;
}

const MAIN_MODEL_URI = monaco.Uri.parse("file:///main.ts");

function readModelDiagnostics(uri: monaco.Uri): readonly EditorDiagnostic[] {
  const markers = monaco.editor.getModelMarkers({ resource: uri });
  const out: EditorDiagnostic[] = [];
  for (const m of markers) {
    if (m.severity !== monaco.MarkerSeverity.Error && m.severity !== monaco.MarkerSeverity.Warning) continue;
    const codeStr = typeof m.code === "string" ? m.code : m.code && typeof m.code === "object" ? m.code.value : undefined;
    out.push({
      severity: m.severity === monaco.MarkerSeverity.Error ? "error" : "warning",
      message: cleanTsHoverText(m.message),
      rawMessage: m.message,
      startLineNumber: m.startLineNumber,
      startColumn: m.startColumn,
      endLineNumber: m.endLineNumber,
      endColumn: m.endColumn,
      ...(codeStr ? { code: codeStr } : {}),
    });
  }
  return out;
}

export function createEditor(container: HTMLElement, options: CreateEditorOptions): PlaygroundEditor {
  initMonacoOnce();

  const existing = monaco.editor.getModel(MAIN_MODEL_URI);
  const model = existing ?? monaco.editor.createModel(options.initialValue, "typescript", MAIN_MODEL_URI);
  if (existing) {
    model.setValue(options.initialValue);
  }

  const editor = monaco.editor.create(container, {
    model,
    theme: options.theme === "dark" ? "chdf-dark" : "chdf-light",
    language: "typescript",
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    lineNumbers: "on",
    lineNumbersMinChars: 2,
    glyphMargin: false,
    folding: false,
    renderLineHighlight: "line",
    fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
    fontSize: 13,
    lineHeight: 21,
    tabSize: 2,
    insertSpaces: true,
    padding: { top: 10, bottom: 10 },
    overviewRulerBorder: false,
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    scrollbar: {
      verticalScrollbarSize: 8,
      horizontalScrollbarSize: 8,
      useShadows: false,
    },
    wordBasedSuggestions: "off",
    suggestOnTriggerCharacters: true,
    suggest: {
      showKeywords: true,
      showSnippets: false,
      showWords: false,
      preview: true,
      showStatusBar: true,
    },
    quickSuggestions: {
      other: true,
      comments: false,
      strings: true,
    },
    quickSuggestionsDelay: 80,
    parameterHints: {
      enabled: true,
    },
    hover: {
      enabled: "on",
      delay: 180,
    },
    fixedOverflowWidgets: true,
  });

  if (typeof document !== "undefined" && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (!model.isDisposed()) {
        monaco.editor.remeasureFonts();
      }
    });
  }

  // Cmd/Ctrl+Enter executes Run Live
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
    options.onRun();
  });

  // macOS-safe autocomplete shortcuts (Ctrl+Space switches input language and Cmd+Space opens Spotlight on macOS).
  // Option+Esc (native macOS / VS Code completion), Cmd/Ctrl+I (VS Code secondary triggerSuggest), and Ctrl+I.
  const openSuggest = (): void => {
    editor.trigger("chdf", "editor.action.triggerSuggest", {});
  };
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Escape, openSuggest);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, openSuggest);
  editor.addCommand(monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyI, openSuggest);

  let suppressChange = false;
  let cachedEmitVersion = -1;
  let cachedEmitJs = "";
  let currentDiagnostics: readonly EditorDiagnostic[] = [];

  const warmEmit = (): void => {
    const ver = model.getVersionId();
    const src = model.getValue();
    void transpileTs(src, model.uri).then((js) => {
      if (!model.isDisposed() && model.getVersionId() === ver) {
        cachedEmitVersion = ver;
        cachedEmitJs = js;
      }
    });
  };
  warmEmit();

  const changeSub = model.onDidChangeContent(() => {
    warmEmit();
    if (suppressChange) return;
    options.onChange(model.getValue());
  });

  const markerSub = monaco.editor.onDidChangeMarkers((uris) => {
    if (!uris.some((u) => u.toString() === model.uri.toString())) return;
    currentDiagnostics = readModelDiagnostics(model.uri);
    options.onDiagnostics?.(currentDiagnostics);
  });

  return {
    getValue(): string {
      return model.getValue();
    },

    setValue(code: string): void {
      if (model.getValue() === code) return;
      suppressChange = true;
      try {
        editor.trigger("chdf", "hideSuggestWidget", {});
        editor.setPosition({ lineNumber: 1, column: 1 });
        model.setValue(code);
        editor.setPosition({ lineNumber: 1, column: 1 });
        editor.setScrollTop(0);
      } finally {
        suppressChange = false;
      }
      warmEmit();
    },

    insertText(text: string): void {
      const sel = editor.getSelection() ?? new monaco.Selection(1, 1, 1, 1);
      editor.executeEdits("chdf-insert", [{ range: sel, text, forceMoveMarkers: true }]);
      editor.focus();
    },

    focus(): void {
      editor.focus();
    },

    setCursor(line: number, column: number): void {
      const clampedLine = Math.max(1, Math.min(line, model.getLineCount()));
      const maxCol = model.getLineMaxColumn(clampedLine);
      const clampedCol = Math.max(1, Math.min(column, maxCol));
      editor.setPosition({ lineNumber: clampedLine, column: clampedCol });
      editor.revealPositionInCenterIfOutsideViewport({ lineNumber: clampedLine, column: clampedCol });
      editor.focus();
    },

    revealPosition(line: number, column: number): void {
      this.setCursor(line, column);
    },

    triggerSuggest(): void {
      editor.focus();
      editor.trigger("chdf", "editor.action.triggerSuggest", {});
    },

    setTheme(theme: "light" | "dark"): void {
      monaco.editor.setTheme(theme === "dark" ? "chdf-dark" : "chdf-light");
    },

    layout(): void {
      editor.layout();
    },

    getDiagnostics(): readonly EditorDiagnostic[] {
      return readModelDiagnostics(model.uri);
    },

    async validateCurrent(): Promise<readonly EditorDiagnostic[]> {
      const getWorker = await monaco.typescript.getTypeScriptWorker();
      const worker = await getWorker(model.uri);
      const uriStr = model.uri.toString();
      const [syn, sem] = await Promise.all([
        worker.getSyntacticDiagnostics(uriStr),
        worker.getSemanticDiagnostics(uriStr),
      ]);
      const ignored = new Set([1375, 1378]);
      const flatten = (msg: string | { readonly messageText: string; readonly next?: readonly unknown[] }): string => {
        if (typeof msg === "string") return msg;
        const rest = Array.isArray(msg.next)
          ? msg.next.map((n) => flatten(n as string | { readonly messageText: string; readonly next?: readonly unknown[] })).join("\n")
          : "";
        return rest ? `${msg.messageText}\n${rest}` : msg.messageText;
      };
      const out: EditorDiagnostic[] = [];
      for (const d of [...syn, ...sem]) {
        if (ignored.has(d.code)) continue;
        const startPos = model.getPositionAt(d.start ?? 0);
        const endPos = model.getPositionAt((d.start ?? 0) + (d.length ?? 0));
        const rawMessage = flatten(d.messageText as string | { readonly messageText: string; readonly next?: readonly unknown[] });
        out.push({
          severity: d.category === 0 ? "warning" : "error",
          message: cleanTsHoverText(rawMessage),
          rawMessage,
          startLineNumber: startPos.lineNumber,
          startColumn: startPos.column,
          endLineNumber: endPos.lineNumber,
          endColumn: endPos.column,
          code: String(d.code),
        });
      }
      return out;
    },

    transpileSync(code?: string): string {
      const text = code ?? model.getValue();
      if (text === model.getValue() && cachedEmitVersion === model.getVersionId() && cachedEmitJs) {
        return cachedEmitJs;
      }
      return stripSimpleTs(text);
    },

    async transpileCurrent(): Promise<string> {
      const ver = model.getVersionId();
      const text = model.getValue();
      if (cachedEmitVersion === ver && cachedEmitJs) return cachedEmitJs;
      const emitted = await transpileTs(text, model.uri);
      if (!model.isDisposed() && model.getVersionId() === ver) {
        cachedEmitVersion = ver;
        cachedEmitJs = emitted;
      }
      return emitted;
    },

    getModel(): monaco.editor.ITextModel {
      return model;
    },

    getRawEditor(): monaco.editor.IStandaloneCodeEditor {
      return editor;
    },

    dispose(): void {
      changeSub.dispose();
      markerSub.dispose();
      editor.dispose();
    },
  };
}
