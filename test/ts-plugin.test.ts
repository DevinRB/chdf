// Tests for @chdf/chdf/ts-plugin (#359, decision 0119):
// exercises a real TypeScript LanguageService wrapped by init({ typescript }).create(...)
// verifying simplified hovers, expr/where completions & diagnostics, fn/aggFn IntelliSense,
// and CJS require() loading for tsserver.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import {
  CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE,
  CHDF_DIAG_FORMULA_SYNTAX,
  CHDF_DIAG_FORMULA_UNKNOWN_COLUMN,
  init,
  simplifyChdfQuickInfo,
  type ChdfPluginConfig,
} from "../src/ts-plugin.ts";

const ROOT = resolve(import.meta.dirname, "..");

function createWrappedService(
  sourceText: string,
  config: ChdfPluginConfig = {},
): { readonly fileName: string; readonly service: ts.LanguageService } {
  const fileName = resolve(ROOT, "__virtual_ts_plugin_test__.ts");
  const files = new Map<string, string>([[fileName, sourceText]]);
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => "1",
    getScriptSnapshot: (name) => {
      const mem = files.get(name);
      if (mem !== undefined) return ts.ScriptSnapshot.fromString(mem);
      const disk = ts.sys.readFile(name);
      return disk !== undefined ? ts.ScriptSnapshot.fromString(disk) : undefined;
    },
    getCurrentDirectory: () => ROOT,
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      noEmit: true,
      strict: true,
    }),
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (name) => files.has(name) || ts.sys.fileExists(name),
    readFile: (name) => files.get(name) ?? ts.sys.readFile(name),
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  const base = ts.createLanguageService(host);
  const plugin = init({ typescript: ts });
  const wrapped = plugin.create({ languageService: base, config });
  return { fileName, service: wrapped };
}

test("decision 0119 (#359) [fixture]: simplifyChdfQuickInfo collapses verbose Frame/Expr types and enriches missing JSDoc from chdf/guide", () => {
  const frameHover = simplifyChdfQuickInfo(
    "const q: Frame<{ readonly symbol: ColType<TStr<'AAPL'>, false>; readonly price: ColType<TDecimal, false>; }>",
    "q",
    "",
  );
  assert.ok(frameHover);
  assert.equal(frameHover.display, "const q: Frame");

  const methodHover = simplifyChdfQuickInfo(
    "(method) NumericKernels<TFloat>.wavg(weight: Typed<\"row\", NumLike, boolean>): Agg<FloatOf<TFloat>, true>",
    "wavg",
    "",
  );
  assert.ok(methodHover);
  assert.ok(methodHover.docs.length > 10, "expected plain-English chdf/guide summary for wavg");

  const fnHover = simplifyChdfQuickInfo(
    "(property) cityHash64: ScalarFnCall",
    "cityHash64",
    "",
  );
  assert.ok(fnHover);
  assert.match(fnHover.docs, /CityHash/);

  // Non-chdf symbols are left untouched.
  assert.equal(simplifyChdfQuickInfo("const x: number", "x", ""), null);
});

test("decision 0119 (#359) [fixture]: ts-plugin provides expr/where completions (columns, built-ins, reductions), diagnostics, simplified hovers, and fn/aggFn IntelliSense", () => {
  const code = `
import { aggFn, expr, fn, t, tableRef, where } from "./src/index.ts";

const trades = tableRef("market", "trades", {
  symbol: t.String,
  price: t.Float64,
  qty: t.UInt32,
});

const q1 = trades
  .filter(where\`pr\`)
  .assign((r) => ({ total: expr\`price * qty\`, badCol: expr\`pric + 1\` }));

const q2 = trades.filter(where\`price == 10\`);
const q3 = trades.filter(where\`sum(price) > 10\`);
const q4 = trades.select((r) => ({ h: fn.cityHash64(r.symbol), a: aggFn.argMax(r.symbol, r.price) }));
`;

  const catalogPath = resolve(ROOT, "dogfood/catalog.json");
  const { fileName, service } = createWrappedService(code, { catalog: catalogPath });

  // 1. Inside callback-free where`pr`: completes active frame columns (`price`, `qty`, `symbol`) + built-ins, NOT reductions (`sum`).
  const whereCursor = code.indexOf("where`pr`") + "where`pr".length;
  const whereComps = service.getCompletionsAtPosition(fileName, whereCursor, undefined);
  assert.ok(whereComps);
  const whereNames = new Set(whereComps.entries.map((e) => e.name));
  assert.ok(whereNames.has("price"), "expected column 'price' in where completions");
  assert.ok(whereNames.has("symbol"), "expected column 'symbol' in where completions");
  assert.ok(whereNames.has("str.lower"), "expected built-in 'str.lower' in where completions");
  assert.ok(!whereNames.has("sum"), "reductions should not be suggested in where`...`");

  // Completion entry details for a column show its ClickHouse type.
  const priceDetail = service.getCompletionEntryDetails(fileName, whereCursor, "price", undefined, undefined, undefined, undefined);
  assert.ok(priceDetail);
  const priceDisplay = priceDetail.displayParts.map((p) => p.text).join("");
  assert.match(priceDisplay, /price:.*Float64/);

  // 2. Inside callback expr`price * qty`: completes columns AND reductions (`sum`, `quantile`).
  const exprCursor = code.indexOf("expr`price * qty`") + "expr`price".length;
  const exprComps = service.getCompletionsAtPosition(fileName, exprCursor, undefined);
  assert.ok(exprComps);
  const exprNames = new Set(exprComps.entries.map((e) => e.name));
  assert.ok(exprNames.has("qty") && exprNames.has("sum") && exprNames.has("quantile"));

  // 3. Inline diagnostics inside expr/where templates:
  //    - unknown column `pric` -> CHDF_DIAG_FORMULA_UNKNOWN_COLUMN with Did you mean "price"?
  //    - `price == 10` -> CHDF_DIAG_FORMULA_SYNTAX mentioning '='
  //    - `sum(price) > 10` inside where`...` -> CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE
  const diags = service.getSemanticDiagnostics(fileName);
  const chdfDiags = diags.filter((d) => d.source === "chdf");
  const unknownCol = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && String(d.messageText).includes('"pric"'));
  assert.ok(unknownCol, `expected unknown column diagnostic for 'pric', got: ${chdfDiags.map((d) => `${d.code}:${d.messageText}`).join(" | ")}`);
  assert.match(String(unknownCol.messageText), /Did you mean "price"\?/);

  const syntaxErr = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_SYNTAX);
  assert.ok(syntaxErr, "expected syntax diagnostic for 'price == 10'");
  assert.match(String(syntaxErr.messageText), /'=='|Use '=' for equality/);

  const redInWhere = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE);
  assert.ok(redInWhere, "expected reduction-in-where diagnostic for 'sum(price) > 10'");

  // 4. Simplified QuickInfo hover on `q1` collapses verbose Frame<...> schema to `Frame`.
  const q1Pos = code.indexOf("const q1") + "const ".length;
  const q1Info = service.getQuickInfoAtPosition(fileName, q1Pos);
  assert.ok(q1Info);
  const q1Text = (q1Info.displayParts ?? []).map((p) => p.text).join("");
  assert.equal(q1Text, "const q1: Frame");

  // 5. fn.* and aggFn.* completions include curated names + catalog snapshot functions + descriptions.
  const fnPos = code.indexOf("fn.cityHash64") + "fn.".length;
  const fnComps = service.getCompletionsAtPosition(fileName, fnPos, undefined);
  assert.ok(fnComps);
  const fnNames = new Set(fnComps.entries.map((e) => e.name));
  assert.ok(fnNames.has("cityHash64"), "expected curated cityHash64 on fn.");
  assert.ok(fnNames.has("sipHash64"), "expected curated sipHash64 on fn.");
  assert.ok(fnNames.has("murmurHash2_64"), "expected catalog-pulled server function murmurHash2_64 on fn.");

  const fnDetail = service.getCompletionEntryDetails(fileName, fnPos, "cityHash64", undefined, undefined, undefined, undefined);
  assert.ok(fnDetail);
  assert.match((fnDetail.documentation ?? []).map((p) => p.text).join(""), /CityHash/);

  const aggPos = code.indexOf("aggFn.argMax") + "aggFn.".length;
  const aggComps = service.getCompletionsAtPosition(fileName, aggPos, undefined);
  assert.ok(aggComps);
  assert.ok(aggComps.entries.some((e) => e.name === "argMax"));
  assert.ok(aggComps.entries.some((e) => e.name === "topKWeighted"));
});

test("decision 0119 (#359) [fixture]: built dist/ts-plugin.cjs loads cleanly via CJS require() for tsserver", async () => {
  const { buildDist } = await import("../tools/build.ts");
  await buildDist();
  const req = createRequire(import.meta.url);
  const cjsInit = req(resolve(ROOT, "dist/ts-plugin.cjs")) as typeof init;
  assert.equal(typeof cjsInit, "function", "dist/ts-plugin.cjs default export must be init function for tsserver");
  const factory = cjsInit({ typescript: ts });
  assert.equal(typeof factory.create, "function");
});
