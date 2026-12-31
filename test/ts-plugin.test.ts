// Tests for @chdf/chdf/ts-plugin (#359, #367, decision 0119):
// exercises a real TypeScript LanguageService wrapped by init({ typescript }).create(...)
// verifying schema-card Frame hovers, expr/where completions & diagnostics (including Grouped.agg
// and 2-arg join callbacks), Cmd+. Quick Fixes, formula hover & Go-to-Definition, 2020 semantic
// tokens, opt-in inlay hints, project-relative reloading catalog.json, fn/aggFn IntelliSense,
// and CJS require() loading for tsserver.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  projectDir: string = ROOT,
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
  const wrapped = plugin.create({
    languageService: base,
    config,
    project: { getCurrentDirectory: () => projectDir },
  });
  return { fileName, service: wrapped };
}

test("decision 0119 (#359, #367) [fixture]: simplifyChdfQuickInfo collapses verbose Frame/Expr types, formats Frame schema cards, and enriches missing JSDoc from chdf/guide", () => {
  const frameHover = simplifyChdfQuickInfo(
    "const q: Frame<{ readonly symbol: ColType<TStr<'AAPL'>, false>; readonly price: ColType<TDecimal, false>; }>",
    "q",
    "",
  );
  assert.ok(frameHover);
  assert.equal(frameHover.display, "const q: Frame");

  const cardHover = simplifyChdfQuickInfo(
    "const q: Frame<{ readonly symbol: ColType<TStr<'AAPL'>, false>; readonly price: ColType<TDecimal, false>; }>",
    "q",
    "",
    [
      { name: "symbol", typeText: "String" },
      { name: "price", typeText: "Decimal" },
    ],
  );
  assert.ok(cardHover);
  assert.equal(cardHover.display, "const q: Frame { symbol: String, price: Decimal }");
  assert.match(cardHover.docs, /Columns \(2\):/);
  assert.match(cardHover.docs, /- `price`: Decimal/);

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

test("decision 0119 (#359, #367) [fixture]: ts-plugin provides schema-card hovers, Grouped.agg & 2-arg join formula context, hover/definition/quick-fixes/semantic-tokens, inlay hints, and reloading project-relative catalog", () => {
  const code = `
import { aggFn, expr, fn, t, tableRef, where } from "./src/index.ts";

const trades = tableRef("market", "trades", {
  symbol: t.String,
  price: t.Float64,
  qty: t.UInt32,
});

const venues = tableRef("market", "venues", {
  symbol: t.String,
  venue: t.String,
});

const q1 = trades
  .filter(where\`pr\`)
  .assign((r) => ({ total: expr\`price * qty\`, badCol: expr\`pric + 1\` }));

const q2 = trades.filter(where\`price == 10 and str.lower(symbol) = 'aapl'\`);
const q3 = trades.filter(where\`sum(price) > 10\`);
const q4 = trades.select((r) => ({ h: fn.cityHash64(r.symbol), a: aggFn.argMax(r.symbol, r.price) }));
const q5 = trades.groupBy("symbol").agg({ gross: expr\`sum(price * qty)\`, typoAgg: expr\`sum(pric)\` });
const q6 = trades.join(venues, { on: ["symbol"], where: (l, r) => where\`\${r.venue} = 'XNAS' and \${l.price} > 0\` });
const q7 = trades.join(venues, { on: ["symbol"], where: (l, r) => where\`venue = 'XNAS' and price > 0\` });
`;

  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-ts-plugin-"));
  try {
    const catPath = join(tmpDir, "catalog.json");
    writeFileSync(
      catPath,
      JSON.stringify({
        functions: { scalar: ["customHashV1"], aggregate: ["customAggV1"] },
        tables: [
          {
            database: "market",
            table: "trades",
            columns: [
              {
                name: "price",
                typeText: "Float64",
                comment: "Executed trade price in USD",
                domain: {},
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    // Relative `./catalog.json` resolved via `project.getCurrentDirectory()` + opt-in inlay hints.
    const { fileName, service } = createWrappedService(
      code,
      { catalog: "./catalog.json", inlayHints: true },
      tmpDir,
    );

    // 1. Inside callback-free where`pr`: completes active frame columns, built-ins, and windowed reductions/ranking functions, NOT arr.map/arr.filter.
    const whereCursor = code.indexOf("where`pr`") + "where`pr".length;
    const whereComps = service.getCompletionsAtPosition(fileName, whereCursor, undefined);
    assert.ok(whereComps);
    const whereNames = new Set(whereComps.entries.map((e) => e.name));
    assert.ok(whereNames.has("price") && whereNames.has("symbol") && whereNames.has("str.lower") && whereNames.has("ln"));
    assert.ok(whereNames.has("sum") && whereNames.has("rowNumber"), "windowed reductions and ranking functions should be suggested in where`...`");
    assert.ok(!whereNames.has("arr.map") && !whereNames.has("arr.filter"), "callback built-ins arr.map/arr.filter must not be suggested in formulas");

    const priceDetail = service.getCompletionEntryDetails(fileName, whereCursor, "price", undefined, undefined, undefined, undefined);
    assert.ok(priceDetail);
    assert.match(priceDetail.displayParts.map((p) => p.text).join(""), /price:.*Float64/);
    assert.match((priceDetail.documentation ?? []).map((p) => p.text).join(""), /Executed trade price in USD/);

    // 2. Callback-free Grouped.agg({ gross: expr`sum(price * qty)`, typoAgg: expr`sum(pric)` })
    const aggExprCursor = code.indexOf("sum(price * qty)") + "sum(pr".length;
    const aggExprComps = service.getCompletionsAtPosition(fileName, aggExprCursor, undefined);
    assert.ok(aggExprComps);
    const aggExprNames = new Set(aggExprComps.entries.map((e) => e.name));
    assert.ok(aggExprNames.has("price") && aggExprNames.has("qty") && aggExprNames.has("sum"), "Grouped.agg should expose active columns and reductions");
    assert.ok(!aggExprNames.has("arr.map") && !aggExprNames.has("arr.filter"));

    // 3. 2-arg join callback `where: (l, r) => where\`...\`` must NOT suggest bare column names (requires `${l.col}` / `${r.col}`).
    const joinWhereCursor = code.indexOf("venue = 'XNAS'") + 3;
    const joinComps = service.getCompletionsAtPosition(fileName, joinWhereCursor, undefined);
    assert.ok(joinComps);
    const joinNames = new Set(joinComps.entries.map((e) => e.name));
    assert.ok(!joinNames.has("venue") && !joinNames.has("price"), "2-arg join where must not suggest bare column names");

    // 4. Inline diagnostics + Cmd+. Quick Fixes (typo, == -> =, reduction-in-where, Grouped.agg typo, 2-arg join bare columns)
    const diags = service.getSemanticDiagnostics(fileName);
    const chdfDiags = diags.filter((d) => d.source === "chdf");
    const unknownCol = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && String(d.messageText).includes('"pric"'));
    assert.ok(unknownCol, "expected unknown column diagnostic for 'pric'");
    assert.match(String(unknownCol.messageText), /Did you mean "price"\?/);

    const typoFixes = service.getCodeFixesAtPosition(
      fileName,
      unknownCol.start!,
      unknownCol.start! + unknownCol.length!,
      [CHDF_DIAG_FORMULA_UNKNOWN_COLUMN],
      {},
      {},
    );
    assert.ok(typoFixes.some((f) => f.description === "Replace 'pric' with 'price'" && f.changes[0]?.textChanges[0]?.newText === "price"));

    const syntaxErr = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_SYNTAX);
    assert.ok(syntaxErr, "expected syntax diagnostic for 'price == 10'");
    const eqFixes = service.getCodeFixesAtPosition(
      fileName,
      syntaxErr.start!,
      syntaxErr.start! + syntaxErr.length!,
      [CHDF_DIAG_FORMULA_SYNTAX],
      {},
      {},
    );
    assert.ok(eqFixes.some((f) => f.description === "Replace '==' with '='" && f.changes[0]?.textChanges[0]?.newText === "="));

    const redInWhere = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE);
    assert.ok(redInWhere, "expected reduction-in-where diagnostic for 'sum(price) > 10'");
    const whereFixes = service.getCodeFixesAtPosition(
      fileName,
      redInWhere.start!,
      redInWhere.start! + redInWhere.length!,
      [CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE],
      {},
      {},
    );
    assert.ok(whereFixes.some((f) => f.changes[0]?.textChanges[0]?.newText === "expr"));

    // Verify Grouped.agg typo `sum(pric)` also produced an unknown-column diagnostic
    const groupedTypoPos = code.indexOf("sum(pric)") + 4;
    assert.ok(
      chdfDiags.some((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && d.start === groupedTypoPos),
      "expected unknown column diagnostic inside callback-free groupBy().agg()",
    );
    // Valid interpolated 2-arg join formula (`q6`) produces zero diagnostics,
    // while bare-column 2-arg join formula (`q7`) rejects both `venue` and `price` with interpolation Quick Fixes.
    const q6Start = code.indexOf("const q6");
    const q7Start = code.indexOf("const q7");
    assert.ok(
      !chdfDiags.some((d) => (d.start ?? 0) >= q6Start && (d.start ?? 0) < q7Start),
      "expected no diagnostics in interpolated 2-arg join where formula",
    );
    const bareVenueDiag = chdfDiags.find((d) => (d.start ?? 0) >= q7Start && String(d.messageText).includes('"venue"'));
    const barePriceDiag = chdfDiags.find((d) => (d.start ?? 0) >= q7Start && String(d.messageText).includes('"price"'));
    assert.ok(bareVenueDiag && barePriceDiag, "expected diagnostics rejecting bare columns in 2-arg join where formula");
    const venueFixes = service.getCodeFixesAtPosition(
      fileName,
      bareVenueDiag.start!,
      bareVenueDiag.start! + bareVenueDiag.length!,
      [CHDF_DIAG_FORMULA_UNKNOWN_COLUMN],
      {},
      {},
    );
    assert.ok(venueFixes.some((f) => f.changes[0]?.textChanges[0]?.newText === "${r.venue}"));

    // 5. Schema-card QuickInfo hover on `q1` shows compact inline columns + full column list in docs
    const q1Pos = code.indexOf("const q1") + "const ".length;
    const q1Info = service.getQuickInfoAtPosition(fileName, q1Pos);
    assert.ok(q1Info);
    const q1Text = (q1Info.displayParts ?? []).map((p) => p.text).join("");
    const q1Docs = (q1Info.documentation ?? []).map((p) => p.text).join("");
    assert.match(q1Text, /^const q1: Frame \{ .*symbol: String.*price: Float64/);
    assert.match(q1Docs, /Columns \(\d+\):/);
    assert.match(q1Docs, /- `total`:/);

    // 6. Formula hover QuickInfo inside expr`price * qty` (column + catalog comment, and built-in `str.lower`)
    const formulaPricePos = code.indexOf("price * qty") + 2;
    const formulaPriceHover = service.getQuickInfoAtPosition(fileName, formulaPricePos);
    assert.ok(formulaPriceHover);
    assert.equal((formulaPriceHover.displayParts ?? []).map((p) => p.text).join(""), "(column) price: Float64");
    assert.match((formulaPriceHover.documentation ?? []).map((p) => p.text).join(""), /Executed trade price in USD/);

    const builtinPos = code.indexOf("str.lower") + 5;
    const builtinHover = service.getQuickInfoAtPosition(fileName, builtinPos);
    assert.ok(builtinHover);
    assert.match((builtinHover.documentation ?? []).map((p) => p.text).join(""), /lowercase/i);

    // 7. Go-to-Definition on `price` inside `expr` jumps directly to `price: t.Float64`
    const defResult = service.getDefinitionAndBoundSpan(fileName, formulaPricePos);
    assert.ok(defResult?.definitions?.length);
    const declSlice = code.slice(defResult.definitions[0]!.textSpan.start, defResult.definitions[0]!.textSpan.start + defResult.definitions[0]!.textSpan.length);
    assert.equal(declSlice, "price");

    // 8. Semantic token highlighting inside formulas (2020 format)
    const sem = service.getEncodedSemanticClassifications(
      fileName,
      { start: 0, length: code.length },
      ts.SemanticClassificationFormat.TwentyTwenty,
    );
    const tokenAt = (needle: string): number | undefined => {
      const idx = code.indexOf(needle);
      for (let i = 0; i < sem.spans.length; i += 3) {
        if (sem.spans[i] === idx && sem.spans[i + 1] === needle.length) return sem.spans[i + 2];
      }
      return undefined;
    };
    assert.ok(tokenAt("price") !== undefined, "expected semantic token for column 'price' inside formula");
    assert.ok(tokenAt("and") !== undefined, "expected semantic token for keyword 'and' inside formula");

    // 9. Opt-in schema-diff inlay hints (`inlayHints: true`) on `.assign()` and `.agg()`
    const hints = service.provideInlayHints(fileName, { start: 0, length: code.length }, {});
    assert.ok(hints.some((h) => String(h.text).includes("+total:")), `expected +total inlay hint on .assign(), got: ${hints.map((h) => h.text).join(" | ")}`);
    assert.ok(hints.some((h) => String(h.text).includes("gross:")), `expected gross inlay hint on .agg(), got: ${hints.map((h) => h.text).join(" | ")}`);

    // 10. Project-relative catalog.json live reload on mtime change
    const fnPos = code.indexOf("fn.cityHash64") + "fn.".length;
    const fnComps1 = service.getCompletionsAtPosition(fileName, fnPos, undefined);
    assert.ok(fnComps1?.entries.some((e) => e.name === "customHashV1"));
    assert.ok(!fnComps1?.entries.some((e) => e.name === "customHashV2"));

    writeFileSync(
      catPath,
      JSON.stringify({ functions: { scalar: ["customHashV2"], aggregate: ["customAggV2"] }, tables: [] }),
      "utf8",
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(catPath, future, future);

    const fnComps2 = service.getCompletionsAtPosition(fileName, fnPos, undefined);
    assert.ok(fnComps2?.entries.some((e) => e.name === "customHashV2"), "expected catalog.json to reload automatically on mtime change");

    const aggPos = code.indexOf("aggFn.argMax") + "aggFn.".length;
    const aggComps = service.getCompletionsAtPosition(fileName, aggPos, undefined);
    assert.ok(aggComps?.entries.some((e) => e.name === "customAggV2"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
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

test("decision 0119 (#416) [fixture]: ts-plugin highlights bare math built-ins and fn.* in formulas, resolves dotted hover docs, and recognizes expanded frame verbs", () => {
  const code = `
import { exact, expr, t, tableRef, ts as tsPack } from "./src/index.ts";
import { qf } from "./src/packs/qf.ts";
import { analytics } from "./src/packs/analytics.ts";
import { genai } from "./src/packs/genai.ts";
import { ops } from "./src/packs/ops.ts";

const trades = tableRef("market", "trades", {
  symbol: t.String,
  price: t.Float64,
  qty: t.UInt32,
});

const q = trades.assign({
  logPx: expr\`ln(price) + sqrt(qty) + round(price, 2)\`,
  hashed: expr\`fn.cityHash64(symbol)\`,
});
const lowered = trades.assign((r) => ({ lo: r.symbol.str.lower() }));
const ytmHelper = qf.bondYtm;
const funnelHelper = analytics.funnel;
const costHelper = genai.costAttribution;
const partHelper = ops.partHealth;
const statsHelper = tsPack.rollingStats;
const exactStdHelper = exact.std;
const rolled = trades.over({ orderBy: "price" }).assign({ x: expr\`pr\` });
`;
  const { fileName, service } = createWrappedService(code);

  // 1. Semantic tokens: bare built-ins (`ln`, `sqrt`, `round`) and `fn.cityHash64` receive function/namespace tokens
  const sem = service.getEncodedSemanticClassifications(
    fileName,
    { start: 0, length: code.length },
    ts.SemanticClassificationFormat.TwentyTwenty,
  );
  const SEM_TOKEN_FUNCTION = ((10 + 1) << 8) | (1 << 4);
  const SEM_TOKEN_NAMESPACE = ((3 + 1) << 8) | (1 << 4);
  const tokenAt = (needle: string, offset = 0, len = needle.length): number | undefined => {
    const idx = code.indexOf(needle) + offset;
    for (let i = 0; i < sem.spans.length; i += 3) {
      if (sem.spans[i] === idx && sem.spans[i + 1] === len) return sem.spans[i + 2];
    }
    return undefined;
  };
  assert.equal(tokenAt("ln(price)", 0, 2), SEM_TOKEN_FUNCTION, "expected SEM_TOKEN_FUNCTION for bare built-in ln");
  assert.equal(tokenAt("sqrt(qty)", 0, 4), SEM_TOKEN_FUNCTION, "expected SEM_TOKEN_FUNCTION for bare built-in sqrt");
  assert.equal(tokenAt("round(price, 2)", 0, 5), SEM_TOKEN_FUNCTION, "expected SEM_TOKEN_FUNCTION for bare built-in round");
  assert.equal(tokenAt("fn.cityHash64", 0, 2), SEM_TOKEN_NAMESPACE, "expected SEM_TOKEN_NAMESPACE for fn");
  assert.equal(tokenAt("fn.cityHash64", 3, "cityHash64".length), SEM_TOKEN_FUNCTION, "expected SEM_TOKEN_FUNCTION for cityHash64");

  // 2. Dotted hover `lookupDoc`: hovering `bondYtm` in `qf.bondYtm`, `funnel` in `analytics.funnel`, `costAttribution` in `genai.costAttribution`, `partHealth` in `ops.partHealth`, `std` in `exact.std`, and `str.lower` resolves guide docs
  const bondPos = code.indexOf("qf.bondYtm") + "qf.".length + 2;
  const bondInfo = service.getQuickInfoAtPosition(fileName, bondPos);
  assert.ok(bondInfo);
  assert.match((bondInfo.documentation ?? []).map((p) => p.text).join(""), /yield|bond|YTM/i);

  const funnelPos = code.indexOf("analytics.funnel") + "analytics.".length + 2;
  const funnelInfo = service.getQuickInfoAtPosition(fileName, funnelPos);
  assert.ok(funnelInfo);
  assert.match((funnelInfo.documentation ?? []).map((p) => p.text).join(""), /windowFunnel|funnel/i);

  const genaiPos = code.indexOf("genai.costAttribution") + "genai.".length + 2;
  const genaiInfo = service.getQuickInfoAtPosition(fileName, genaiPos);
  assert.ok(genaiInfo);
  assert.match((genaiInfo.documentation ?? []).map((p) => p.text).join(""), /asofJoin|pricing|cost/i);

  const opsPos = code.indexOf("ops.partHealth") + "ops.".length + 2;
  const opsInfo = service.getQuickInfoAtPosition(fileName, opsPos);
  assert.ok(opsInfo);
  assert.match((opsInfo.documentation ?? []).map((p) => p.text).join(""), /system\.parts|part|compression/i);

  const exactPos = code.indexOf("exact.std") + "exact.".length + 1;
  const exactInfo = service.getQuickInfoAtPosition(fileName, exactPos);
  assert.ok(exactInfo);
  assert.match((exactInfo.documentation ?? []).map((p) => p.text).join(""), /standard deviation|Int256|exact/i);

  const strLowerSimp = simplifyChdfQuickInfo(
    "(method) StringAccessors.lower(): RowExpr<TStr<string>, false>",
    "str.lower",
    "",
  );
  assert.ok(strLowerSimp);
  assert.match(strLowerSimp.docs, /lowercase/i);

  // 3. Expanded FRAME_VERB_METHODS recognizes `.over(...)` chain context for formula completions
  const overCursor = code.indexOf("expr`pr`") + "expr`pr".length;
  const overComps = service.getCompletionsAtPosition(fileName, overCursor, undefined);
  assert.ok(overComps);
  assert.ok(overComps.entries.some((e) => e.name === "price"));
});

test("decision 0119, 0136, 0139 (#439, H4) [fixture]: ts-plugin handles null & null helpers, filters arr.exists/arr.all, recognizes final/explode/last/bind/cached, and cleans TJson/TTuple + JsonAccessors/TupleAccessors", () => {
  // 1. simplifyChdfQuickInfo cleans TJson, TTuple, and recognizes JsonAccessors & TupleAccessors
  const jsonTupleCard = simplifyChdfQuickInfo(
    "const row: RowExpr<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TJson, false>]>, false>",
    "row",
    "",
  );
  assert.ok(jsonTupleCard);
  assert.match(jsonTupleCard.display, /Tuple\(Int32, JSON\)/);

  const jsonPathHover = simplifyChdfQuickInfo(
    "(method) JsonAccessors.jsonPath<T>(path: string, type: TypeSpec<T>): RowExpr<T, true>",
    "jsonPath",
    "",
  );
  assert.ok(jsonPathHover);
  assert.match(jsonPathHover.docs, /JSON/i);

  const tupleAtHover = simplifyChdfQuickInfo(
    "(method) TupleAccessors.tupleAt(index: 1): RowExpr<TInt<32, true>, false>",
    "tupleAt",
    "",
  );
  assert.ok(tupleAtHover);
  assert.match(tupleAtHover.docs, /Tuple/i);

  // 2. Formula completions, semantic tokens, arr.exists/arr.all filtering, and final/explode verb contexts
  const code = `
import { expr, t, tableRef, where } from "./src/index.ts";

const events = tableRef("analytics", "events", {
  ts: t.DateTime("UTC"),
  price: t.Nullable(t.Float64),
  tags: t.Array(t.String),
  payload: t.JSON,
  pair: t.Tuple(t.Int32, t.String),
});

const qNull = events
  .filter(where\`notNull(price) and isNull(price) = false\`)
  .assign({ safe: expr\`fillNull(price, 0)\`, nothing: expr\`null\` });

const qFinal = events.final().filter(where\`pr\`);
const qExplode = events.explode("tags", { as: "tag" }).filter(where\`ta\`);
`;
  const { fileName, service } = createWrappedService(code);

  const finalCursor = code.indexOf("where`pr`") + "where`pr".length;
  const finalComps = service.getCompletionsAtPosition(fileName, finalCursor, undefined);
  assert.ok(finalComps);
  const finalNames = new Set(finalComps.entries.map((e) => e.name));
  assert.ok(finalNames.has("price"), "final() chain must expose active columns");
  assert.ok(finalNames.has("null"), "formula completions must include null keyword");
  assert.ok(finalNames.has("isNull") && finalNames.has("notNull") && finalNames.has("fillNull"), "formula completions must include null helpers");
  assert.ok(!finalNames.has("arr.exists") && !finalNames.has("arr.all"), "callback built-ins arr.exists/arr.all must not be suggested in formulas");

  const explodeCursor = code.indexOf("where`ta`") + "where`ta".length;
  const explodeComps = service.getCompletionsAtPosition(fileName, explodeCursor, undefined);
  assert.ok(explodeComps);
  assert.ok(explodeComps.entries.some((e) => e.name === "tag"), "explode() chain must expose unnested column in formula completions");

  // Semantic tokens for isNull, notNull, fillNull (function) and null (keyword)
  const sem = service.getEncodedSemanticClassifications(
    fileName,
    { start: 0, length: code.length },
    ts.SemanticClassificationFormat.TwentyTwenty,
  );
  const SEM_TOKEN_FUNCTION = ((10 + 1) << 8) | (1 << 4);
  const SEM_TOKEN_KEYWORD = ((8 + 1) << 8) | (1 << 3);
  const tokenAt = (needle: string, offset = 0, len = needle.length): number | undefined => {
    const idx = code.indexOf(needle) + offset;
    for (let i = 0; i < sem.spans.length; i += 3) {
      if (sem.spans[i] === idx && sem.spans[i + 1] === len) return sem.spans[i + 2];
    }
    return undefined;
  };
  assert.equal(tokenAt("notNull(price)", 0, 7), SEM_TOKEN_FUNCTION);
  assert.equal(tokenAt("isNull(price)", 0, 6), SEM_TOKEN_FUNCTION);
  assert.equal(tokenAt("fillNull(price, 0)", 0, 8), SEM_TOKEN_FUNCTION);
  assert.equal(tokenAt("expr`null`", 5, 4), SEM_TOKEN_KEYWORD);
});

test("decision 0119, 0176 (#538) [fixture]: ts-plugin preserves nominal Brand on TStr, disambiguates colliding CatalogCache columns, and renders SemanticTable/SemanticModel hover cards", () => {
  // 1. Nominal Brand preserved in cleanChdfTypeAtoms / simplifyChdfQuickInfo (unbranded stays bare String)
  const branded = simplifyChdfQuickInfo('const id: RowExpr<TStr<string, "figi">, false>', "id", "");
  assert.ok(branded);
  assert.match(branded.display, /String<"figi">/);

  const unbranded = simplifyChdfQuickInfo("const s: RowExpr<TStr<string, string>, false>", "s", "");
  assert.ok(unbranded);
  assert.match(unbranded.display, /\bString\b/);
  assert.doesNotMatch(unbranded.display, /String</);

  // 2. SemanticTable & SemanticModel hover cards + colliding CatalogCache bare-column disambiguation
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-ts-538-"));
  try {
    const catPath = join(tmpDir, "catalog.json");
    writeFileSync(
      catPath,
      JSON.stringify({
        snapshotVersion: "0.5",
        serverVersion: "26.8.0",
        pulledAt: "2026-12-19T00:00:00Z",
        catalogVersion: "v538",
        tables: [
          {
            database: "shop",
            table: "orders",
            engine: "MergeTree",
            sortingKey: ["id"],
            primaryKey: ["id"],
            columns: [
              { name: "id", position: 1, typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
              { name: "status", position: 2, typeText: "String", dtype: { kind: "string" }, comment: "Order lifecycle status", keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: { list: { standing: "declared", sources: ["annotation"], values: [{ value: "open" }, { value: "closed" }] } } },
              { name: "order_total", position: 3, typeText: "Float64", dtype: { kind: "float", bits: 64 }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
            ],
            constraints: [],
            roles: { inferred: {}, annotated: {} },
          },
          {
            database: "shop",
            table: "shipments",
            engine: "MergeTree",
            sortingKey: ["id"],
            primaryKey: ["id"],
            columns: [
              { name: "id", position: 1, typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
              { name: "status", position: 2, typeText: "String", dtype: { kind: "string" }, comment: "Shipment transit status", keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: { list: { standing: "declared", sources: ["annotation"], values: [{ value: "in_transit" }, { value: "delivered" }] } } },
              { name: "carrier", position: 3, typeText: "String", dtype: { kind: "string" }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
            ],
            constraints: [],
            roles: { inferred: {}, annotated: {} },
          },
        ],
        dictionaries: [],
      }),
      "utf8",
    );

    const code = `
import { count, createModel, t, tableRef, where } from "./src/index.ts";

const orders = tableRef("shop", "orders", {
  id: t.UInt64,
  status: t.String,
  order_total: t.Float64,
});
const shipments = tableRef("shop", "shipments", {
  id: t.UInt64,
  status: t.String,
  carrier: t.String,
});
const narrow = tableRef("shop", "ambig", {
  id: t.UInt64,
  status: t.String,
});

const qShip = shipments.filter(where\`status = 'delivered'\`);
const qAmbig = narrow.filter(where\`status = 'open'\`);

const sem = createModel({ shop: { orders, shipments } }, {
  shop: {
    orders: {
      measures: (r) => ({ cnt: count(), rev: r.order_total.sum() }),
    },
  },
});
const semOrders = sem.db.shop.orders;
`;
    const { fileName, service } = createWrappedService(code, { catalog: catPath });

    // Narrowed collision: shipments has `carrier`, so hovering `status` inside `shipments` resolves `shop.shipments` (NOT `shop.orders`!)
    const shipStatusPos = code.indexOf("where`status = 'delivered'`") + "where`".length + 2;
    const shipHover = service.getQuickInfoAtPosition(fileName, shipStatusPos);
    assert.ok(shipHover);
    const shipDocs = (shipHover.documentation ?? []).map((p) => p.text).join("");
    assert.match(shipDocs, /shop\.shipments/);
    assert.match(shipDocs, /Shipment transit status/);
    assert.doesNotMatch(shipDocs, /Order lifecycle status/);

    // Ambiguous collision: narrow has only `{ id, status }` matching BOTH tables -> shows table-qualified disambiguation for both!
    const ambigStatusPos = code.indexOf("where`status = 'open'`") + "where`".length + 2;
    const ambigHover = service.getQuickInfoAtPosition(fileName, ambigStatusPos);
    assert.ok(ambigHover);
    const ambigDocs = (ambigHover.documentation ?? []).map((p) => p.text).join("");
    assert.match(ambigDocs, /shop\.orders/);
    assert.match(ambigDocs, /shop\.shipments/);

    // SemanticModel hover card lists tables
    const semPos = code.indexOf("const sem =") + "const ".length + 1;
    const semHover = service.getQuickInfoAtPosition(fileName, semPos);
    assert.ok(semHover);
    const semDisp = (semHover.displayParts ?? []).map((p) => p.text).join("");
    const semDocs = (semHover.documentation ?? []).map((p) => p.text).join("");
    assert.match(semDisp, /SemanticModel \(2 tables\)/);
    assert.match(semDocs, /shop\.orders/);
    assert.match(semDocs, /shop\.shipments/);

    // SemanticTable hover card lists columns
    const semOrdersPos = code.indexOf("const semOrders =") + "const ".length + 2;
    const semOrdersHover = service.getQuickInfoAtPosition(fileName, semOrdersPos);
    assert.ok(semOrdersHover);
    const semOrdersDisp = (semOrdersHover.displayParts ?? []).map((p) => p.text).join("");
    const semOrdersDocs = (semOrdersHover.documentation ?? []).map((p) => p.text).join("");
    assert.match(semOrdersDisp, /SemanticTable \{/);
    assert.match(semOrdersDocs, /Columns \(3\)/);
    assert.match(semOrdersDocs, /order_total/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("decision 0119, 0181 (#568) [fixture]: ts-plugin handles 0.4.0 verbs, aliased/namespace expr & where tags, and preserves full multi-argument hover signatures", () => {
  // 1. Multi-argument signatures over 180 chars are preserved intact (no mid-parameter truncation).
  const longSig =
    "(method) Frame.asofJoin(right: Frame, options: { readonly on?: string | readonly string[]; readonly time: string | readonly [string, string]; readonly direction?: \"backward\" | \"forward\" | \"nearest\"; readonly tolerance?: FixedDurationInput; readonly tieBreak: \"unique\" | string; }): Frame";
  assert.ok(longSig.length > 220 && longSig.length < 400);
  const longHover = simplifyChdfQuickInfo(longSig, "asofJoin", "");
  assert.ok(longHover);
  assert.equal(longHover.display, longSig, "signatures under 400 chars should not be truncated");
  assert.ok(!longHover.display.endsWith("…"));

  // Over-400-char hover truncates cleanly at a boundary rather than mid-identifier.
  const hugeSig =
    "(method) Frame.join(right: Frame, options: { " +
    Array.from({ length: 20 }, (_, i) => `readonly optionName${i}: string`).join(", ") +
    " }): Frame";
  assert.ok(hugeSig.length > 400);
  const hugeHover = simplifyChdfQuickInfo(hugeSig, "join", "");
  assert.ok(hugeHover);
  assert.ok(hugeHover.display.length <= 400 && hugeHover.display.endsWith("…"));
  assert.ok(!/optionName\d?…$/.test(hugeHover.display), `expected boundary truncation, got: ${hugeHover.display.slice(-30)}`);

  // 2. Live LanguageService: 0.4.0 verbs (qualify, unionByName, dedup, dropMatching, renameWith) + aliased & namespace expr/where tags.
  const code = `
import { dictGet, expr as e, sql, t, tableRef, where as w } from "./src/index.ts";
import * as chdf from "./src/index.ts";

const trades = tableRef("market", "trades", {
  symbol: t.String,
  price: t.Float64,
  qty: t.UInt32,
  tmp_flag: t.Bool,
});
const extra = tableRef("market", "extra", {
  symbol: t.String,
  price: t.Float64,
  venue: t.String,
});

const qQualify = trades.qualify(w\`price > 10\`);
const qQualifyBad = trades.qualify(w\`pric > 10\`);
const qAliasExpr = trades.assign({ gross: e\`price * qty\`, aliasTypo: e\`pric + 1\` });
const qAliasRedInWhere = trades.filter(w\`sum(price) > 10\`);
const qNsWhere = trades.filter(chdf.where\`price > 10 and str.lower(symbol) = 'aapl'\`);
const qNsExpr = trades.assign({ net: chdf.expr\`price * qty\`, nsTypo: chdf.expr\`pric * 2\` });
const qNsRedInWhere = trades.filter(chdf.where\`sum(price) > 10\`);

const qChain = trades
  .renameWith({ prefix: "t_" })
  .dedup("t_symbol")
  .unionByName(extra)
  .filter(chdf.where\`t_pr\`);
const qDrop = trades.dropMatching(/^tmp_/).filter(chdf.where\`price > 10\`);

const customTag = (strings: TemplateStringsArray) => strings[0] ?? "";
const nonChdf = customTag\`not_a_column == 1\`;
const rawSql = sql\`not_a_column == 1\`;
const dictCall = dictGet("market.venues", "name", trades.c.symbol);
`;

  const { fileName, service } = createWrappedService(code);

  // 2a. Completions work inside aliased `w`...``, aliased `e`...``, namespace `chdf.where`...``, and chained 0.4.0 verbs.
  const qualifyCursor = code.indexOf("w`price > 10`") + "w`pr".length;
  const qualifyComps = service.getCompletionsAtPosition(fileName, qualifyCursor, undefined);
  assert.ok(qualifyComps?.entries.some((x) => x.name === "price"), "aliased w`...` inside .qualify() should complete active columns");
  assert.ok(qualifyComps?.entries.some((x) => x.name === "sum") && qualifyComps?.entries.some((x) => x.name === "rowNumber"), "aliased w`...` inside .qualify() should suggest windowed reductions and ranking functions");

  const aliasExprCursor = code.indexOf("e`price * qty`") + "e`pr".length;
  const aliasExprComps = service.getCompletionsAtPosition(fileName, aliasExprCursor, undefined);
  assert.ok(aliasExprComps?.entries.some((x) => x.name === "price") && aliasExprComps?.entries.some((x) => x.name === "sum"), "aliased e`...` should complete columns and reductions");

  const nsWhereCursor = code.indexOf("chdf.where`price > 10") + "chdf.where`pr".length;
  const nsWhereComps = service.getCompletionsAtPosition(fileName, nsWhereCursor, undefined);
  assert.ok(nsWhereComps?.entries.some((x) => x.name === "price") && nsWhereComps?.entries.some((x) => x.name === "sum") && nsWhereComps?.entries.some((x) => x.name === "rowNumber"), "namespace chdf.where`...` should complete columns and windowed reductions");

  const chainCursor = code.indexOf("chdf.where`t_pr`") + "chdf.where`t_pr".length;
  const chainComps = service.getCompletionsAtPosition(fileName, chainCursor, undefined);
  const chainNames = new Set((chainComps?.entries ?? []).map((x) => x.name));
  assert.ok(chainNames.has("t_price") && chainNames.has("venue"), "renameWith -> dedup -> unionByName chain should expose merged columns");

  // 2b. Hover docs work inside aliased and namespace tags.
  const aliasHoverPos = code.indexOf("e`price * qty`") + "e`".length + 2;
  const aliasHover = service.getQuickInfoAtPosition(fileName, aliasHoverPos);
  assert.equal((aliasHover?.displayParts ?? []).map((p) => p.text).join(""), "(column) price: Float64");

  const nsBuiltinPos = code.indexOf("chdf.where`price > 10 and str.lower") + "chdf.where`price > 10 and str.".length + 2;
  const nsBuiltinHover = service.getQuickInfoAtPosition(fileName, nsBuiltinPos);
  assert.match((nsBuiltinHover?.documentation ?? []).map((p) => p.text).join(""), /lowercase/i);

  // Live hover on multi-argument dictGet preserves full signature (previously truncated at 180 chars).
  const dictPos = code.lastIndexOf("dictGet(") + 2;
  const dictHover = service.getQuickInfoAtPosition(fileName, dictPos);
  const dictDisp = (dictHover?.displayParts ?? []).map((p) => p.text).join("");
  assert.ok(dictDisp.length > 180, `expected full dictGet signature > 180 chars, got (${dictDisp.length}): ${dictDisp}`);
  assert.ok(!dictDisp.endsWith("…"), `dictGet hover should not be truncated: ${dictDisp}`);

  // 2c. Diagnostics fire on aliased & namespace tags (and NOT on customTag or sql`...`).
  const chdfDiags = service.getSemanticDiagnostics(fileName).filter((d) => d.source === "chdf");
  const posOf = (needle: string) => code.indexOf(needle);

  assert.ok(chdfDiags.some((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && d.start === posOf("w`pric > 10`") + 2), "unknown column inside .qualify(w`...`)");
  assert.ok(chdfDiags.some((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && d.start === posOf("e`pric + 1`") + 2), "unknown column inside aliased e`...`");
  assert.ok(chdfDiags.some((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && d.start === posOf("chdf.expr`pric * 2`") + "chdf.expr`".length), "unknown column inside namespace chdf.expr`...`");

  const aliasRedDiag = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE && d.start === posOf("w`sum(price) > 10`") + 2);
  assert.ok(aliasRedDiag, "reduction-in-where diagnostic for aliased w`...`");
  // Aliased `w` must not emit a corrupt 5-char replacement over `w` + template chars.
  const aliasFixes = service.getCodeFixesAtPosition(fileName, aliasRedDiag.start!, aliasRedDiag.start! + aliasRedDiag.length!, [CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE], {}, {});
  assert.equal(aliasFixes.filter((f) => f.fixName.startsWith("chdf-")).length, 0, "aliased w`...` should not emit broken where->expr span replacement");

  const nsRedDiag = chdfDiags.find((d) => d.code === CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE && d.start === posOf("chdf.where`sum(price) > 10`") + "chdf.where`".length);
  assert.ok(nsRedDiag, "reduction-in-where diagnostic for namespace chdf.where`...`");
  const nsFixes = service.getCodeFixesAtPosition(fileName, nsRedDiag.start!, nsRedDiag.start! + nsRedDiag.length!, [CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE], {}, {});
  const nsFix = nsFixes.find((f) => f.fixName.startsWith("chdf-"));
  assert.ok(nsFix, "namespace chdf.where`...` should offer where->expr quick fix");
  const nsChange = nsFix.changes[0]!.textChanges[0]!;
  assert.equal(code.slice(nsChange.span.start, nsChange.span.start + nsChange.span.length), "where", "quick fix must target only the .where property name");
  assert.equal(nsChange.newText, "expr");

  // Non-chdf customTag and sql`...` produce zero chdf formula diagnostics.
  const nonChdfStart = posOf("const nonChdf");
  assert.ok(!chdfDiags.some((d) => (d.start ?? 0) >= nonChdfStart), "customTag and sql`...` must not trigger chdf formula diagnostics");

  // 2d. Semantic tokens are emitted inside aliased and namespace tags.
  const sem = service.getEncodedSemanticClassifications(fileName, { start: 0, length: code.length }, ts.SemanticClassificationFormat.TwentyTwenty);
  const hasToken = (idx: number, len: number): boolean => {
    for (let i = 0; i < sem.spans.length; i += 3) {
      if (sem.spans[i] === idx && sem.spans[i + 1] === len) return true;
    }
    return false;
  };
  assert.ok(hasToken(posOf("w`price > 10`") + 2, "price".length), "semantic token in aliased w`...`");
  assert.ok(hasToken(posOf("e`price * qty`") + 2, "price".length), "semantic token in aliased e`...`");
  assert.ok(hasToken(posOf("chdf.expr`price * qty`") + "chdf.expr`".length, "price".length), "semantic token in namespace chdf.expr`...`");
  assert.ok(hasToken(posOf("chdf.where`price > 10") + "chdf.where`".length, "price".length), "semantic token in namespace chdf.where`...`");
});

test("L2 [fixture]: ts-plugin resolves active formula columns across #569 verbs including groupBy().withTotals().agg(), pivot(), and mixed select()", () => {
  const code = `
import { expr, t, tableRef } from "./src/index.ts";

const trades = tableRef("fin", "trades", {
  sym: t.String,
  side: t.Enum("buy", "sell"),
  price: t.Nullable(t.Float64),
  qty: t.Float64,
});

const qTot = trades.dropNull("price").groupBy("sym").withTotals().agg({ vwap: expr\`sum(pr)\` });
const qPiv = trades.fillNull({ price: 0 }).pivot({ by: "sym", on: "side", agg: expr\`sum(qt)\` });
const qMix = trades.cast({ qty: t.Float64 }).select("sym", { notional: expr\`pr\` });
const qGb = trades.groupBy("sym", { bucket: expr\`pr\` }).count("n");
`;
  const { fileName, service } = createWrappedService(code);

  const totCursor = code.indexOf("expr`sum(pr)`") + "expr`sum(pr".length;
  const totComps = service.getCompletionsAtPosition(fileName, totCursor, undefined);
  assert.ok(totComps?.entries.some((e) => e.name === "price"), "groupBy().withTotals().agg() must expose active frame columns");

  const pivCursor = code.indexOf("expr`sum(qt)`") + "expr`sum(qt".length;
  const pivComps = service.getCompletionsAtPosition(fileName, pivCursor, undefined);
  assert.ok(pivComps?.entries.some((e) => e.name === "qty"), "pivot() must expose active frame columns");

  const mixCursor = code.indexOf("notional: expr`pr`") + "notional: expr`pr".length;
  const mixComps = service.getCompletionsAtPosition(fileName, mixCursor, undefined);
  assert.ok(mixComps?.entries.some((e) => e.name === "price"), "mixed select() must expose active frame columns");

  const gbCursor = code.indexOf("bucket: expr`pr`") + "bucket: expr`pr".length;
  const gbComps = service.getCompletionsAtPosition(fileName, gbCursor, undefined);
  assert.ok(gbComps?.entries.some((e) => e.name === "price"), "mixed groupBy() must expose active frame columns");
});

test("L8 [fixture]: (decision 0187, #576) ts-plugin supports <> Quick Fix, windowed reductions in where, named-arg column checks, #576 completions/tokens, and VSCode grammar sync", async () => {
  const { readFileSync } = await import("node:fs");
  const code = `
import { expr, t, tableRef, where } from "./src/index.ts";

const trades = tableRef("fin", "trades", {
  sym: t.String,
  title: t.String,
  price: t.Nullable(t.Float64),
  score: t.Int32,
});

const qNe = trades.filter(where\`score <> 10\`);
const qWinOk = trades.qualify(where\`rowNumber(desc(score)).over(sym) <= 3 and title ilike '%bug%' and price is not null\`);
const qWinBad = trades.qualify(where\`rowNumber(desc(score)) <= 3\`);
const qNamedTypo = trades.assign({ s: expr\`sum(price).over(by: symbl)\` });
const qSugar = trades.assign({
  a: expr\`abs(score) + (price ?? 0)\`,
  share: expr\`price / sum(price).over(sym)\`,
  comp: expr\`ab\`,
});
`;
  const { fileName, service } = createWrappedService(code);
  const diags = service.getSemanticDiagnostics(fileName).filter((d) => d.source === "chdf");

  // 1. `<>` triggers syntax diagnostic + Replace '<>' with '!=' Quick Fix
  const neStart = code.indexOf("score <> 10") + "score ".length;
  const neDiag = diags.find((d) => d.code === CHDF_DIAG_FORMULA_SYNTAX && d.start === neStart);
  assert.ok(neDiag, `expected <> syntax diagnostic at ${neStart}`);
  const neFixes = service.getCodeFixesAtPosition(fileName, neDiag.start!, neDiag.start! + neDiag.length!, [CHDF_DIAG_FORMULA_SYNTAX], {}, {});
  assert.ok(neFixes.some((f) => f.description === "Replace '<>' with '!='" && f.changes[0]?.textChanges[0]?.newText === "!="));

  // 2. Windowed reduction inside where`...` produces zero diagnostics; unwindowed reduction still fails
  const qWinOkStart = code.indexOf("const qWinOk");
  const qWinBadStart = code.indexOf("const qWinBad");
  const qNamedStart = code.indexOf("const qNamedTypo");
  assert.ok(!diags.some((d) => (d.start ?? 0) >= qWinOkStart && (d.start ?? 0) < qWinBadStart), "windowed where`rowNumber(...).over(...)` should have zero diagnostics");
  assert.ok(
    diags.some((d) => d.code === CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE && (d.start ?? 0) >= qWinBadStart && (d.start ?? 0) < qNamedStart),
    "unwindowed rowNumber() in where`...` must still emit CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE",
  );

  // 3. Column typo inside named arg `by: symbl` is caught with Quick Fix (and `by` is NOT flagged as unknown column)
  const typoDiag = diags.find((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN && String(d.messageText).includes('"symbl"'));
  assert.ok(typoDiag, "expected unknown column diagnostic for typo inside named arg by: symbl");
  assert.ok(!diags.some((d) => String(d.messageText).includes('"by"')), "named argument key 'by' must not be flagged as an unknown column");
  const typoFixes = service.getCodeFixesAtPosition(fileName, typoDiag.start!, typoDiag.start! + typoDiag.length!, [CHDF_DIAG_FORMULA_UNKNOWN_COLUMN], {}, {});
  assert.ok(typoFixes.some((f) => f.changes[0]?.textChanges[0]?.newText === "sym"));

  // 4. Completions include #576 helpers and SQL keywords
  const compCursor = code.indexOf("expr`ab`") + "expr`ab".length;
  const comps = service.getCompletionsAtPosition(fileName, compCursor, undefined);
  const compNames = new Set((comps?.entries ?? []).map((e) => e.name));
  for (const want of ["abs", "floordiv", "divOrNull", "divOrZero", "cast", "concat", "concatWs", "agoDate", "endOfMonth", "mapValues", "shift", "diff", "pctChange", "is", "like", "ilike"]) {
    assert.ok(compNames.has(want), `formula completions missing ${want}`);
  }

  // 5. Semantic tokens classify abs, .over, is, ilike, and named arg key `by:`
  const sem = service.getEncodedSemanticClassifications(fileName, { start: 0, length: code.length }, ts.SemanticClassificationFormat.TwentyTwenty);
  const SEM_TOKEN_FUNCTION = ((10 + 1) << 8) | (1 << 4);
  const SEM_TOKEN_KEYWORD = ((8 + 1) << 8) | (1 << 3);
  const tokenAt = (needle: string, offset = 0, len = needle.length): number | undefined => {
    const idx = code.indexOf(needle) + offset;
    for (let i = 0; i < sem.spans.length; i += 3) {
      if (sem.spans[i] === idx && sem.spans[i + 1] === len) return sem.spans[i + 2];
    }
    return undefined;
  };
  assert.equal(tokenAt("abs(score)", 0, 3), SEM_TOKEN_FUNCTION);
  assert.equal(tokenAt(".over(sym)", 1, 4), SEM_TOKEN_FUNCTION);
  assert.equal(tokenAt("ilike '%bug%'", 0, 5), SEM_TOKEN_KEYWORD);
  assert.equal(tokenAt("is not null", 0, 2), SEM_TOKEN_KEYWORD);
  assert.equal(tokenAt("by: symbl", 0, 2), SEM_TOKEN_KEYWORD);

  // 6. VSCode TextMate grammar is valid JSON and includes new operators, scopes, and helpers
  const tm = JSON.parse(readFileSync(resolve(ROOT, "editors/vscode/syntaxes/chdf-formula.tmLanguage.json"), "utf8")) as {
    repository: Record<string, { match?: string; patterns?: { match?: string }[] }>;
  };
  assert.match(tm.repository["builtin-bare"]!.match!, /\babs\b/);
  assert.match(tm.repository["builtin-bare"]!.match!, /\bfloordiv\b/);
  assert.match(tm.repository["builtin-bare"]!.match!, /\bmapValues\b/);
  assert.match(tm.repository["builtin-bare"]!.match!, /\bshift\b/);
  assert.match(tm.repository["combinator-scope"]!.match!, /over\|cum\|roll/);
  assert.match(tm.repository["operators"]!.match!, /\\\?\\\?/);
  assert.match(tm.repository["keywords"]!.patterns![0]!.match!, /\bis\|like\|ilike\b/);
});

test("L2 [fixture]: (decision 0193, #580) ts-plugin resolves active formula columns across sample(), unpivot(), groupBy().withRollup().agg(), and groupBy().withCube().agg()", () => {
  const code = `
import { expr, t, tableRef, where } from "./src/index.ts";

const trades = tableRef("fin", "trades", {
  sym: t.String,
  venue: t.String,
  price: t.Float64,
  bid: t.Float64,
});

const qSample = trades.sample(0.1).filter(where\`pr > 0\`);
const qRoll = trades.groupBy("sym", "venue").withRollup().agg({ tot: expr\`sum(pr)\` });
const qCube = trades.groupBy("sym", "venue").withCube().agg({ tot: expr\`sum(bi)\` });
const qUnpiv = trades.unpivot({ columns: ["price", "bid"], nameAs: "side", valueAs: "val" }).filter(where\`va > 0\`);
`;
  const { fileName, service } = createWrappedService(code);

  const sCursor = code.indexOf("where`pr > 0`") + "where`pr".length;
  assert.ok(service.getCompletionsAtPosition(fileName, sCursor, undefined)?.entries.some((e) => e.name === "price"), "sample() must expose active columns");

  const rCursor = code.indexOf("expr`sum(pr)`") + "expr`sum(pr".length;
  assert.ok(service.getCompletionsAtPosition(fileName, rCursor, undefined)?.entries.some((e) => e.name === "price"), "groupBy().withRollup().agg() must expose active columns");

  const cCursor = code.indexOf("expr`sum(bi)`") + "expr`sum(bi".length;
  assert.ok(service.getCompletionsAtPosition(fileName, cCursor, undefined)?.entries.some((e) => e.name === "bid"), "groupBy().withCube().agg() must expose active columns");

  const uCursor = code.indexOf("where`va > 0`") + "where`va".length;
  const uEntries = service.getCompletionsAtPosition(fileName, uCursor, undefined)?.entries ?? [];
  assert.ok(uEntries.some((e) => e.name === "val"), "unpivot() must expose valueAs column");
  assert.ok(uEntries.some((e) => e.name === "side"), "unpivot() must expose nameAs column");
  assert.ok(!uEntries.some((e) => e.name === "price"), "unpivot() must drop unpivoted source columns");
});

test("L8 [fixture]: (decision 0211, #619) ts-plugin and VSCode TextMate grammar cover quantiles, topK, windowFunnel, eqNullSafe/<=>, inRange, widen, two-sided .roll, and dt.parse options", () => {
  const code = `
import { expr, t, tableRef, where } from "./src/index.ts";

const events = tableRef("analytics", "events", {
  user_id: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.Int64,
  fee: t.Nullable(t.Float64),
  ev: t.String,
  raw_dt: t.String,
});

const okExpr = events.assign({
  w: expr\`widen(qty)\`,
  eq: expr\`eqNullSafe(fee, price) and fee <=> null\`,
  r: expr\`mean(price).roll(1, 1, by: user_id, orderBy: ts)\`,
  p: expr\`dt.parse(raw_dt, type: 'Date32', format: '%Y-%m-%d')\`,
  s: expr\`shift(price, 1, 0, by: user_id, orderBy: ts)\`,
});
const okAgg = events.groupBy("user_id").agg({
  qs: expr\`quantiles(price, [0.5, 0.95], approx: true)\`,
  tk: expr\`topK(ev, 3, loadFactor: 5)\`,
  wf: expr\`windowFunnel('1h', ts, ev = 'view', ev = 'buy', mode: 'strict_order')\`,
});
const okWhere = events.qualify(where\`inRange(ts, '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z') and windowFunnel('1h', ts, ev = 'view', ev = 'buy').over(user_id) >= 2\`);
const badWhere = events.filter(where\`windowFunnel('1h', ts, ev = 'view', ev = 'buy') >= 2\`);
`;
  const { fileName, service } = createWrappedService(code);
  const diags = service.getSemanticDiagnostics(fileName);
  const whereRedDiags = diags.filter((d) => d.code === 98002);
  assert.equal(whereRedDiags.length, 1, `expected only unwindowed windowFunnel in where to flag 98002, got ${whereRedDiags.map((d) => d.messageText).join("; ")}`);
  assert.match(String(whereRedDiags[0]!.messageText), /windowFunnel/);
  assert.equal(diags.filter((d) => d.code === 98001).length, 0, `unexpected syntax diagnostics: ${diags.filter((d) => d.code === 98001).map((d) => d.messageText).join("; ")}`);
  assert.equal(diags.filter((d) => d.code === 98003).length, 0, `unexpected unknown-column diagnostics: ${diags.filter((d) => d.code === 98003).map((d) => d.messageText).join("; ")}`);

  // Completions inside expr`` include new reductions and helpers
  const exprCursor = code.indexOf("expr`widen(qty)`") + "expr`".length;
  const compNames = new Set((service.getCompletionsAtPosition(fileName, exprCursor, undefined)?.entries ?? []).map((e) => e.name));
  for (const want of ["quantiles", "topK", "windowFunnel", "eqNullSafe", "inRange", "widen", "lag", "lead"]) {
    assert.ok(compNames.has(want), `expr formula completions missing ${want}`);
  }

  // VSCode TextMate grammar includes all #619 functions and <=> operator
  const tm = JSON.parse(readFileSync(resolve(ROOT, "editors/vscode/syntaxes/chdf-formula.tmLanguage.json"), "utf8")) as {
    repository: Record<string, { match?: string }>;
  };
  const bareRe = new RegExp(tm.repository["builtin-bare"]!.match!);
  for (const call of ["widen(qty)", "eqNullSafe(a, b)", "inRange(ts, a, b)"]) {
    assert.ok(bareRe.test(call), `builtin-bare missing match for ${call}`);
  }
  const aggRe = new RegExp(tm.repository["reduction-call"]!.match!);
  for (const call of ["quantiles(x, [0.5])", "topK(ev, 3)", "windowFunnel('1h', ts, a)"]) {
    assert.ok(aggRe.test(call), `reduction-call missing match for ${call}`);
  }
  assert.ok(new RegExp(tm.repository["operators"]!.match!).test("<=>"), "operators rule must match <=>");
});

test("L2, L8 [fixture]: (decision 0119, #671, M-32) ts-plugin simplifies named dual-mode pack hovers, renders Table/TableHandle/UnopenedTable schema cards, and suggests window/reduction completions in where`...`", () => {
  // 1. Direct simplifyChdfQuickInfo checks for FrameLike/SameFrame/FrameFn and Table/UnopenedTable schema cards
  const dualHover = simplifyChdfQuickInfo(
    '(alias) const drawdown: { <F extends FrameLike, const K extends NumericKey<SchemaOfFrame<F>>>(frame: F, opts: DrawdownOptions<SchemaOfFrame<F>, K>): SameFrame<F, PackAssign<SchemaOfFrame<F>, {}>>; <S extends Schema>(opts: DrawdownOptions<S, string>): FrameFn<S, PackAssign<S, {}>>; }',
    "drawdown",
    "",
  );
  assert.ok(dualHover, "dual-mode pack signature using FrameLike/SameFrame/FrameFn must trigger simplification");
  assert.ok(!dualHover.display.includes("<F extends FrameLike"), `expected call-sig type params stripped, got: ${dualHover.display}`);
  assert.ok(!dualHover.display.includes("PackAssign<"), `expected PackAssign<...> collapsed, got: ${dualHover.display}`);
  assert.match(dualHover.display, /SameFrame/);
  assert.match(dualHover.display, /FrameFn/);
  assert.match(dualHover.docs, /drawdown/i, "expected chdf/guide pack summary for named drawdown import");

  const cols = [
    { name: "symbol", typeText: "String" },
    { name: "price", typeText: "Float64" },
  ] as const;

  const tableCard = simplifyChdfQuickInfo(
    "const tbl: Table<SchemaOfSpec<{ symbol: TypeSpec<TStr<string, ''>, false>; price: TypeSpec<TFloat, false> }>>",
    "tbl",
    "",
    cols,
  );
  assert.ok(tableCard);
  assert.equal(tableCard.display, "const tbl: Table { symbol: String, price: Float64 }");
  assert.match(tableCard.docs, /Columns \(2\):/);
  assert.match(tableCard.docs, /- `price`: Float64/);

  const unopenedCard = simplifyChdfQuickInfo(
    "const handle: UnopenedTable<{ readonly symbol: ColType<TStr, false>; readonly price: ColType<TFloat, false> }>",
    "handle",
    "",
    cols,
  );
  assert.ok(unopenedCard);
  assert.equal(unopenedCard.display, "const handle: UnopenedTable { symbol: String, price: Float64 }");
  assert.match(unopenedCard.docs, /Columns \(2\):/);
  assert.match(unopenedCard.docs, /- `symbol`: String/);

  // Non-chdf Table<number> must remain untouched
  assert.equal(simplifyChdfQuickInfo("const userGrid: Table<number>", "userGrid", ""), null);

  // 2. Live LanguageService checks: named dual-mode pack imports, Table/TableHandle schema cards, and where`...` window/reduction completions
  const code = `
import { t, tableRef, where } from "./src/index.ts";
import { drawdown } from "./src/packs/qf.ts";
import { funnel } from "./src/packs/analytics.ts";
import type { Frame, Table, TableHandle } from "./spec/contracts.ts";

interface NonChdfTable<T> { rows: T[]; }

const trades = tableRef("market", "trades", {
  symbol: t.String,
  price: t.Float64,
  score: t.Int32,
});

type TradeSchema = typeof trades extends Frame<infer S> ? S : never;
const collectedTbl: Table<TradeSchema> = null as never;
const unopenedHandle: TableHandle<TradeSchema> = null as never;
const plainGrid: NonChdfTable<number> = { rows: [1, 2] };

const ddRef = drawdown;
const fnRef = funnel;

const qWhereComp = trades.qualify(where\`ro\`);
const qWhereScope = trades.qualify(where\`rowNumber(desc(score)).\`);
const qWhereScopePart = trades.qualify(where\`sum(price).ov\`);
`;
  const { fileName, service } = createWrappedService(code);

  // 2a. Named dual-mode pack hover simplifies and enriches guide docs
  const ddPos = code.indexOf("= drawdown;") + 3;
  const ddHover = service.getQuickInfoAtPosition(fileName, ddPos);
  assert.ok(ddHover);
  const ddDisp = (ddHover.displayParts ?? []).map((p) => p.text).join("");
  const ddDocs = (ddHover.documentation ?? []).map((p) => p.text).join("");
  assert.ok(!ddDisp.includes("<F extends FrameLike"), `named drawdown hover should strip verbose type params, got: ${ddDisp}`);
  assert.match(ddDisp, /SameFrame/);
  assert.match(ddDocs, /drawdown/i);

  const fnPos = code.indexOf("= funnel;") + 3;
  const fnHover = service.getQuickInfoAtPosition(fileName, fnPos);
  assert.ok(fnHover);
  const fnDisp = (fnHover.displayParts ?? []).map((p) => p.text).join("");
  const fnDocs = (fnHover.documentation ?? []).map((p) => p.text).join("");
  assert.ok(!fnDisp.includes("<F extends FrameLike"), `named funnel hover should strip verbose type params, got: ${fnDisp}`);
  assert.match(fnDocs, /windowFunnel|funnel/i);

  // 2b. Table<S> and TableHandle<S> render schema cards; non-chdf Table is left untouched
  const tblPos = code.indexOf("const collectedTbl") + "const ".length + 2;
  const tblHover = service.getQuickInfoAtPosition(fileName, tblPos);
  assert.ok(tblHover);
  const tblDisp = (tblHover.displayParts ?? []).map((p) => p.text).join("");
  const tblDocs = (tblHover.documentation ?? []).map((p) => p.text).join("");
  assert.match(tblDisp, /Table \{ symbol: String, price: Float64, score: Int32 \}/);
  assert.match(tblDocs, /Columns \(3\):/);
  assert.match(tblDocs, /- `score`: Int32/);

  const handlePos = code.indexOf("const unopenedHandle") + "const ".length + 2;
  const handleHover = service.getQuickInfoAtPosition(fileName, handlePos);
  assert.ok(handleHover);
  const handleDisp = (handleHover.displayParts ?? []).map((p) => p.text).join("");
  const handleDocs = (handleHover.documentation ?? []).map((p) => p.text).join("");
  assert.match(handleDisp, /TableHandle \{ symbol: String, price: Float64, score: Int32 \}/);
  assert.match(handleDocs, /Columns \(3\):/);
  assert.match(handleDocs, /- `price`: Float64/);

  const plainPos = code.indexOf("const plainGrid") + "const ".length + 2;
  const plainHover = service.getQuickInfoAtPosition(fileName, plainPos);
  assert.ok(plainHover);
  assert.match((plainHover.displayParts ?? []).map((p) => p.text).join(""), /NonChdfTable<number>/);
  assert.equal((plainHover.documentation ?? []).map((p) => p.text).join(""), "");

  // 2c. Window and reduction completions inside where`...` (including dot-scope completions after `).`)
  const whereCursor = code.indexOf("where`ro`") + "where`ro".length;
  const whereNames = new Set((service.getCompletionsAtPosition(fileName, whereCursor, undefined)?.entries ?? []).map((e) => e.name));
  for (const want of ["rowNumber", "rank", "denseRank", "ntile", "percentRank", "cumeDist", "nthValue", "sum", "mean", "windowFunnel", "quantiles", "topK", "shift", "lag", "lead"]) {
    assert.ok(whereNames.has(want), `where\`...\` completions missing ${want}`);
  }

  const scopeCursor = code.indexOf("rowNumber(desc(score)).`") + "rowNumber(desc(score)).".length;
  const scopeComps = service.getCompletionsAtPosition(fileName, scopeCursor, undefined);
  assert.ok(scopeComps, "expected dot-scope completions after ).");
  assert.equal(scopeComps.isMemberCompletion, true);
  const scopeNames = new Set(scopeComps.entries.map((e) => e.name));
  for (const want of ["over", "cum", "roll", "where", "distinct"]) {
    assert.ok(scopeNames.has(want), `where\`...\` dot-scope completions missing ${want}`);
  }

  const partCursor = code.indexOf("sum(price).ov`") + "sum(price).ov".length;
  const partComps = service.getCompletionsAtPosition(fileName, partCursor, undefined);
  const overSpan = partComps?.entries.find((e) => e.name === "over")?.replacementSpan;
  assert.ok(overSpan, "expected replacementSpan on partial .ov completion");
  assert.equal(code.slice(overSpan.start, overSpan.start + overSpan.length), "ov");
});

test("L2 [fixture]: (decision 0228, #676) ts-plugin inlay hints cover all 14 0.4.0 schema-changing verbs, Grouped subtotal keys, and avoid expression/non-chdf false positives", () => {
  const code = `
import { t, tableRef } from "./src/index.ts";

const base = tableRef("sales", "orders", {
  dept: t.String,
  region: t.String,
  price: t.Float64,
  qty: t.UInt32,
  note: t.Nullable(t.String),
  tags: t.Array(t.String),
});

const wide = tableRef("sales", "quarterly", {
  dept: t.String,
  q1: t.Float64,
  q2: t.Float64,
});

const long = tableRef("sales", "long_q", {
  dept: t.String,
  quarter: t.String,
  rev: t.Float64,
});

const other = tableRef("sales", "orders_extra", {
  dept: t.String,
  region: t.String,
  price: t.Float64,
  qty: t.UInt32,
  note: t.Nullable(t.String),
  tags: t.Array(t.String),
  extra: t.String,
});

const lookup = tableRef("sales", "dept_meta", {
  dept: t.String,
  tier: t.String,
});

const h1 = base.selectMatching(/^p/);
const h2 = base.dropMatching(/^t/);
const h3a = base.renameWith({ prefix: "p_" });
const h3b = base.renameWith((n) => n.toUpperCase());
const h4a = base.assignEach(["qty"], (c) => c.cast(t.Float64));
const h4b = base.assignEach(/^p/, (c) => c.mul(2));
const h5 = base.fillNull({ note: "n/a" });
const h6 = base.dropNull("note");
const h7 = base.cast({ qty: t.Float64 });
const h8 = wide.unpivot({ columns: ["q1", "q2"], nameAs: "quarter", valueAs: "rev" });
const h9 = base.countBy("dept");
const h10a = base.withTotals();
const h10b = base.groupBy("dept").withTotals();
const h11 = base.groupBy("dept").withRollup();
const h12 = base.groupBy("dept", "region").withCube();
const h13 = long.pivot({ by: "dept", on: "quarter", values: ["q1", "q2"], agg: (r) => r.rev.sum() });
const h14 = base.unionByName(other);
const hCount = base.groupBy("dept").count();
const hDrop = base.drop("note");
const hRename = base.rename({ qty: "units" });
const hExplode = base.explode("tags");
const hJoin = base.leftJoin(lookup, { on: "dept" });

// Negative cases: expression-level .fillNull()/.cast(), Frame.count() Promise, and Array.join() must NOT emit hints
const noExprHint = base.assign((r) => ({ cleaned: r.note.fillNull("x"), fQty: r.qty.cast(t.Float64) }));
const noPromiseCount = base.count();
const noArrayJoin = ["a", "b"].join(",");
`;
  const { fileName, service } = createWrappedService(code, { inlayHints: true });
  const hints = service.provideInlayHints(fileName, { start: 0, length: code.length }, {});

  const hintFor = (stmtPrefix: string): string | undefined => {
    const start = code.indexOf(stmtPrefix);
    assert.ok(start >= 0, `missing test statement: ${stmtPrefix}`);
    const end = code.indexOf(";", start);
    const matching = hints.filter((h) => h.position >= start && h.position <= end);
    return matching.map((h) => String(h.text)).join(" | ") || undefined;
  };

  assert.equal(hintFor("const h1 = "), " → { dynamic }", "selectMatching should emit { dynamic }");
  assert.equal(hintFor("const h2 = "), " → { dynamic }", "dropMatching should emit { dynamic }");
  assert.match(hintFor("const h3a = ") ?? "", /p_dept: String/, "renameWith({ prefix }) should emit renamed columns");
  assert.equal(hintFor("const h3b = "), " → { dynamic }", "renameWith(fn) should emit { dynamic }");
  assert.match(hintFor("const h4a = ") ?? "", /~qty: Float64/, "assignEach(cols) should emit type-diff hint");
  assert.equal(hintFor("const h4b = "), " → { dynamic }", "assignEach(regex) should emit { dynamic }");
  assert.match(hintFor("const h5 = ") ?? "", /~note: String/, "fillNull should show narrowed non-nullable column");
  assert.match(hintFor("const h6 = ") ?? "", /~note: String/, "dropNull should show narrowed non-nullable column");
  assert.match(hintFor("const h7 = ") ?? "", /~qty: Float64/, "cast should show updated column dtype");
  assert.match(hintFor("const h8 = ") ?? "", /quarter: String.*rev: Float64/, "unpivot should show melted columns");
  assert.match(hintFor("const h9 = ") ?? "", /dept: String.*count: UInt64/, "countBy should show key and count");
  assert.match(hintFor("const h10a = ") ?? "", /~dept: Nullable\(String\)/, "Frame.withTotals should show nullable columns");
  assert.match(hintFor("const h10b = ") ?? "", /~dept: Nullable\(String\)/, "Grouped.withTotals should show nullable group keys");
  assert.match(hintFor("const h11 = ") ?? "", /~dept: Nullable\(String\)/, "Grouped.withRollup should show nullable group keys");
  assert.match(hintFor("const h12 = ") ?? "", /~dept: Nullable\(String\).*~region: Nullable\(String\)/, "Grouped.withCube should show nullable group keys");
  assert.match(hintFor("const h13 = ") ?? "", /dept: String.*q1:.*q2:/, "pivot should show pivoted columns");
  assert.match(hintFor("const h14 = ") ?? "", /\+extra: Nullable\(String\)/, "unionByName should show added columns");
  assert.match(hintFor("const hCount = ") ?? "", /dept: String.*count: UInt64/, "Grouped.count should show key and count");
  assert.match(hintFor("const hDrop = ") ?? "", /-note/, "drop should show removed column");
  assert.match(hintFor("const hRename = ") ?? "", /\+units: UInt32.*-qty/, "rename should show added and removed columns");
  assert.match(hintFor("const hExplode = ") ?? "", /~tags: String/, "explode should show element dtype");
  assert.match(hintFor("const hJoin = ") ?? "", /\+tier: Nullable\(String\)/, "leftJoin should show joined right columns");

  // Negative checks: inner expression calls, Frame.count(), and Array.join() must not produce spurious hints
  const exprStart = code.indexOf('r.note.fillNull("x")');
  const exprEnd = code.indexOf("r.qty.cast(t.Float64)") + "r.qty.cast(t.Float64)".length;
  const innerExprHints = hints.filter((h) => h.position >= exprStart && h.position <= exprEnd);
  assert.equal(innerExprHints.length, 0, `expression-level fillNull/cast must not emit inlay hints, got: ${innerExprHints.map((h) => h.text).join(" | ")}`);
  assert.equal(hintFor("const noPromiseCount = "), undefined, "Frame.count() returning Promise<bigint> must not emit inlay hints");
  assert.equal(hintFor("const noArrayJoin = "), undefined, "Array.join() must not emit inlay hints");
});

test("L2 [fixture]: (decision 0228, #676) ts-plugin and demo share src/hover-format.ts with zero duplicated simplifier drift", async () => {
  const { cleanChdfTypeAtoms, pickGuideDoc, simplifyChdfTypeDisplay } = await import("../src/hover-format.ts");
  const { cleanTsHoverText, simplifyTypeSignature } = await import("../demo/src/format.ts");

  // Both ts-plugin and demo collapse CoreOps intersections, call-signature type params, and PackAssign cleanly
  const raw =
    '(alias) const executionVsMid: { <F extends FrameLike, R extends MatchingFrame<F>>(trades: F, quotes: R, opts?: ExecutionVsMidOptions<SchemaOfFrame<F>, SchemaOfFrame<R>>): SameFrame<F, PackAssign<SchemaOfFrame<F>, {}>>; <R extends FrameLike>(quotes: R, opts?: ExecutionVsMidOptions<DynamicSchema, SchemaOfFrame<R>>): ExecutionVsMidFn<R>; }';
  const pluginHover = simplifyChdfQuickInfo(raw, "executionVsMid", "");
  assert.ok(pluginHover);
  assert.ok(!pluginHover.display.includes("<F extends FrameLike"));
  assert.ok(!pluginHover.display.includes("PackAssign<"));
  assert.match(pluginHover.display, /SameFrame/);

  const demoSig = simplifyTypeSignature(raw);
  assert.ok(!demoSig.includes("<F extends FrameLike"), `demo simplifyTypeSignature must strip call-sig type params via shared module, got: ${demoSig}`);
  assert.ok(!demoSig.includes("PackAssign<"), `demo simplifyTypeSignature must collapse PackAssign via shared module, got: ${demoSig}`);
  assert.match(demoSig, /Frame/);

  // Shared helpers produce consistent cleaned atoms
  assert.equal(cleanChdfTypeAtoms('ColType<TStr<string, "OrderId">, false>'), 'String<"OrderId">');
  assert.equal(cleanTsHoverText('ColType<TStr<string, "OrderId">, false>'), 'String<"OrderId">');
  assert.equal(
    simplifyChdfTypeDisplay(cleanTsHoverText('const x: CoreOps<"row", TInt<64, false>, false> & NumericOps<"row", TInt<64, false>, false> & SortOps')),
    "const x: UInt64",
  );
  assert.equal(
    simplifyChdfQuickInfo('(property) price: CoreOps<"row", TFloat, false> & NumericOps<"row", TFloat, false> & SortOps', "price", "")?.display,
    "(property) price: Float64",
  );
  // Nominal Row*Expr / Agg*Expr sub-interfaces (decision 0236, #713) unwrap to plain ClickHouse types
  assert.equal(simplifyTypeSignature(cleanTsHoverText('RowStringExpr<String, false>')), "String");
  assert.equal(simplifyTypeSignature(cleanTsHoverText('RowStringExpr<TStr<string, "">, false>')), "String");
  assert.equal(simplifyTypeSignature(cleanTsHoverText('RowHintedStringExpr<"BUY" | "SELL", "", true>')), 'Nullable(String ("BUY" | "SELL"))');
  assert.equal(simplifyTypeSignature(cleanTsHoverText('RowIntExpr<TInt<32, true, number>, false>')), "Int32");
  assert.equal(simplifyTypeSignature(cleanTsHoverText('RowFloatExpr<true>')), "Nullable(Float64)");
  assert.equal(simplifyTypeSignature(cleanTsHoverText('AggIntExpr<TInt<64, true, number>, false>')), "Int64");
  assert.equal(simplifyTypeSignature(cleanTsHoverText('AggBoolExpr<true>')), "Nullable(Bool)");
  assert.equal(simplifyTypeSignature(cleanTsHoverText('AggTimeExpr<false>')), "DateTime");
  assert.equal(
    simplifyChdfQuickInfo('(property) town: RowStringExpr<TStr<string, "">, false>', "town", "")?.display,
    "(property) town: String",
  );
  assert.equal(
    simplifyChdfQuickInfo('(property) vol: AggFloatExpr<false>', "vol", "")?.display,
    "(property) vol: Float64",
  );
  assert.equal(
    pickGuideDoc("executionVsMid", raw, (name) =>
      name === "executionVsMid"
        ? [{ name: "qf.executionVsMid", category: "pack", summary: "Compare trade execution prices to mid." }]
        : [],
    )?.name,
    "qf.executionVsMid",
  );
});

test("L2 [fixture]: (#734, decision 0241) ts-plugin handles .after() and .tail() hover docs, formula completion context, and inlay hints", () => {
  const code = `
import { expr, t, tableRef, toLocal, where } from "./src/index.ts";

const trades = tableRef("market", "trades", {
  ts: t.DateTime64(3, "UTC"),
  id: t.Int64,
  price: t.Float64,
  qty: t.UInt32,
});

const paged = trades
  .sortBy("ts", "id")
  .after({ ts: "2026-01-01T00:00:00.000Z", id: 100n })
  .filter(where\`pr\`)
  .assign({ gross: expr\`price * qty\` });

const localTail = toLocal([{ ts: new Date(), id: 1n, price: 10.5 }]).tail(5);
const afterOnly = trades.sortBy("ts", "id").after({ ts: "2026-01-01T00:00:00.000Z", id: 100n });
`;
  const { fileName, service } = createWrappedService(code, { inlayHints: true });

  // 1. Formula completion inside .after(...).filter(where`pr`) still resolves active columns
  const whereCursor = code.indexOf("where`pr`") + "where`pr".length;
  const comps = service.getCompletionsAtPosition(fileName, whereCursor, undefined);
  assert.ok(comps);
  const compNames = new Set(comps.entries.map((e) => e.name));
  assert.ok(compNames.has("price") && compNames.has("id") && compNames.has("ts"), "expected active columns after .after()");

  // 2. QuickInfo hover on .after() and .tail() preserves chdf docs & schema cards
  const afterPos = code.indexOf(".after(") + 2;
  const afterHover = service.getQuickInfoAtPosition(fileName, afterPos);
  assert.ok(afterHover, "expected QuickInfo on .after()");
  const afterDocs = (afterHover.documentation ?? []).map((p) => p.text).join("");
  assert.match(afterDocs, /cursor/i, `expected cursor docs on .after(), got: ${afterDocs}`);

  const tailPos = code.indexOf(".tail(") + 2;
  const tailHover = service.getQuickInfoAtPosition(fileName, tailPos);
  assert.ok(tailHover, "expected QuickInfo on .tail()");
  const tailDocs = (tailHover.documentation ?? []).map((p) => p.text).join("");
  assert.match(tailDocs, /last/i, `expected tail docs on .tail(), got: ${tailDocs}`);

  // 3. simplifyChdfQuickInfo enriches .after() and .tail() from chdf/guide when JSDoc is absent
  const synthAfter = simplifyChdfQuickInfo("(method) Frame<S>.after(cursor: string | CursorInput<S>): Frame<S>", "after", "");
  assert.ok(synthAfter);
  assert.match(synthAfter.docs, /keyset cursor/i);
  const synthTail = simplifyChdfQuickInfo("(method) LocalFrame<S>.tail(n?: number): Table<S>", "tail", "");
  assert.ok(synthTail);
  assert.match(synthTail.docs, /last `n` rows/i);

  // 4. Inlay hints: .assign() after .after() emits +gross hint, while schema-preserving .after() and .tail() emit no spurious schema-diff hints
  const hints = service.provideInlayHints(fileName, { start: 0, length: code.length }, {});
  assert.ok(hints.some((h) => String(h.text).includes("+gross:")), `expected +gross inlay hint after .after(), got: ${hints.map((h) => h.text).join(" | ")}`);
  const tailStart = code.indexOf("const localTail");
  const tailEnd = code.indexOf(";", tailStart);
  assert.equal(hints.filter((h) => h.position >= tailStart && h.position <= tailEnd).length, 0, ".tail() must not emit spurious schema-diff inlay hints");
  const afterOnlyStart = code.indexOf("const afterOnly");
  const afterOnlyEnd = code.indexOf(";", afterOnlyStart);
  assert.equal(hints.filter((h) => h.position >= afterOnlyStart && h.position <= afterOnlyEnd).length, 0, ".after() must not emit spurious schema-diff inlay hints");
});


