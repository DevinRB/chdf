// Build script for release-ready npm packaging (`dist/*.js`, `dist/*.d.ts`, executable `dist/cli.js`).
//
// Design (decision 0097, #414):
// - Bundles all shared ESM entry points (`index`, `guide`, `arrow`, `sealed`, `seal`, `packs/*`, `chdb`, `sources`, `io`, `cli`)
//   with `splitting: true` so shared singletons (`Fr`, `ChdfError`, `codec.ts` Arrow registry, `Ex`, `TableImpl`)
//   are identical across every sub-path and CLI import while `chdf/sealed` stays 100% compiler-free, Arrow-free, and Node-free.
// - Preserves `import "./arrow.js"` inside `dist/index.js` so `package.json`'s
//   `"sideEffects": ["./dist/arrow.js", "./src/arrow.ts"]` retains automatic ArrowStream registration
//   in downstream bundlers while keeping pure folded exports (`model`, `local`, `source`, `ts`, `exact`)
//   tree-shakeable when unused.
// - Strips unused `types.binary` / `types.unary` tables from `dist/guide.js` via `guideTypesTrimPlugin`.
// - Keeps `dist/cli.js` executable (`#!/usr/bin/env node`, mode 0755) while sharing chunks with `dist/index.js`.
// - Emits clean `.d.ts` declarations backed by `spec/contracts.ts` (verified on TS 5.0 floor and TS 7.0 current).
//
// Usage:
//   npm run build                  build dist/
//   node tools/build.ts --verify   build dist/ and verify sealed isolation + runtime-to-.d.ts export parity

import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";
import { build, type Plugin } from "esbuild";
import ts from "ts-floor";
import { guideTypesTrimPlugin, verifyPackTreeShaking, wkGeoJsonStubPlugin } from "./budgets.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "dist");

interface SubpathManifestEntry {
  readonly subpath: string;
  readonly importPath: string;
  readonly pack?: string;
  readonly src: string;
  readonly distJs: string;
  readonly distDts: string;
  readonly cjsRequire?: string;
  readonly tier: "stable" | "experimental";
  readonly kind: "core" | "pack" | "integration";
  readonly isolation: readonly string[];
}

const SUBPATHS_MANIFEST: readonly SubpathManifestEntry[] = (
  JSON.parse(readFileSync(resolve(ROOT, "spec/data/subpaths.json"), "utf8")) as {
    readonly subpaths: readonly SubpathManifestEntry[];
  }
).subpaths;

const PACK_NAMES: readonly string[] = SUBPATHS_MANIFEST.filter((s) => s.kind === "pack" && s.pack).map((s) => s.pack!);

const CONTRACTS_SRC = resolve(ROOT, "spec/contracts.ts").replaceAll("\\", "/");
const CONTRACTS_DIST_JS = "dist/contracts.js";

function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function relativeJsSpecifier(fromDistDts: string, targetDistJs: string): string {
  const rel = posix.relative(posix.dirname(toPosix(fromDistDts)), toPosix(targetDistJs));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function runRawTscDeclarations(outDir: string): void {
  const tscBin = resolve(ROOT, "node_modules/typescript/bin/tsc");
  try {
    execFileSync(
      process.execPath,
      [
        tscBin,
        "--ignoreConfig",
        "--declaration",
        "--emitDeclarationOnly",
        "--target",
        "es2023",
        "--module",
        "nodenext",
        "--moduleResolution",
        "nodenext",
        "--types",
        "node",
        "--strict",
        "--skipLibCheck",
        "--allowImportingTsExtensions",
        "--outDir",
        outDir,
        ...SUBPATHS_MANIFEST.map((s) => resolve(ROOT, s.src)),
      ],
      { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
    );
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`Failed to emit declarations via tsc:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
  }
}

interface HelperImportBinding {
  readonly orig: string;
  readonly local: string;
  readonly spec: string;
  readonly isTypeOnly: boolean;
}

interface HelperDeclRecord {
  readonly name: string;
  readonly isValue: boolean;
  readonly isType: boolean;
  readonly node: ts.Statement;
  readonly text: string;
  readonly refs: ReadonlySet<string>;
}

interface ParsedDtsModule {
  readonly absPath: string;
  readonly sf: ts.SourceFile;
  readonly declsByName: ReadonlyMap<string, readonly HelperDeclRecord[]>;
  readonly importsByLocal: ReadonlyMap<string, HelperImportBinding>;
  readonly importTypeRefs: readonly { readonly spec: string; readonly name: string }[];
  readonly contractNamespaceAlias?: string;
}

function collectAstRefs(rootNode: ts.Node, out: Set<string>, importTypeRefs: { spec: string; name: string }[], sf: ts.SourceFile): void {
  const leftmostIdent = (node: ts.EntityName | ts.Expression): string | undefined => {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isQualifiedName(node)) return leftmostIdent(node.left);
    if (ts.isPropertyAccessExpression(node)) return leftmostIdent(node.expression);
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal) && node.qualifier) {
        const name = leftmostIdent(node.qualifier);
        if (name) importTypeRefs.push({ spec: node.argument.literal.text, name });
      }
      if (node.typeArguments) for (const ta of node.typeArguments) visit(ta);
      return;
    }
    if (ts.isTypeReferenceNode(node)) {
      const name = leftmostIdent(node.typeName);
      if (name) out.add(name);
      if (node.typeArguments) for (const ta of node.typeArguments) visit(ta);
      return;
    }
    if (ts.isTypeQueryNode(node)) {
      const name = leftmostIdent(node.exprName);
      if (name) out.add(name);
      return;
    }
    if (ts.isExpressionWithTypeArguments(node)) {
      const name = leftmostIdent(node.expression);
      if (name) out.add(name);
      if (node.typeArguments) for (const ta of node.typeArguments) visit(ta);
      return;
    }
    if (ts.isComputedPropertyName(node)) {
      const name = leftmostIdent(node.expression);
      if (name) out.add(name);
      return;
    }
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node) || ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node) || ts.isParameter(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name);
      if (ts.isMethodSignature(node) || ts.isMethodDeclaration(node)) {
        if (node.typeParameters) for (const tp of node.typeParameters) visit(tp);
        for (const p of node.parameters) visit(p);
        if (node.type) visit(node.type);
        return;
      }
      if (node.type) visit(node.type);
      return;
    }
    if (ts.isTypeParameterDeclaration(node)) {
      if (node.constraint) visit(node.constraint);
      if (node.default) visit(node.default);
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      if (node.typeParameters) for (const tp of node.typeParameters) visit(tp);
      visit(node.type);
      return;
    }
    if (ts.isInterfaceDeclaration(node)) {
      if (node.typeParameters) for (const tp of node.typeParameters) visit(tp);
      if (node.heritageClauses) for (const hc of node.heritageClauses) visit(hc);
      for (const m of node.members) visit(m);
      return;
    }
    if (ts.isClassDeclaration(node)) {
      if (node.typeParameters) for (const tp of node.typeParameters) visit(tp);
      if (node.heritageClauses) for (const hc of node.heritageClauses) visit(hc);
      for (const m of node.members) visit(m);
      return;
    }
    if (ts.isFunctionDeclaration(node)) {
      if (node.typeParameters) for (const tp of node.typeParameters) visit(tp);
      for (const p of node.parameters) visit(p);
      if (node.type) visit(node.type);
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.type) visit(node.type);
      if (node.initializer) visit(node.initializer);
      return;
    }
    if (ts.isIdentifier(node)) {
      // Avoid collecting bare property names in object/binding contexts; only type/expression positions reach here.
      if (node.parent && ts.isEnumMember(node.parent) && node.parent.name === node) return;
      if (node.parent && (ts.isTypeParameterDeclaration(node.parent) && node.parent.name === node)) return;
      if (node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return;
      void sf;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(rootNode);
}

function extractDeclText(sf: ts.SourceFile, stmt: ts.Statement, stripExport: boolean): string {
  const fullStart = stmt.getFullStart();
  const ranges = ts.getLeadingCommentRanges(sf.text, fullStart) ?? [];
  const docRange = ranges.find((r) => sf.text.slice(r.pos, r.end).startsWith("/**"));
  const start = docRange ? docRange.pos : stmt.getStart(sf);
  let text = sf.text.slice(start, stmt.getEnd());
  if (stripExport) {
    const stmtStartOffset = stmt.getStart(sf) - start;
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const exportMod = mods?.find((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exportMod) {
      const modStart = exportMod.getStart(sf) - start;
      let modEnd = exportMod.getEnd() - start;
      while (modEnd < text.length && (text[modEnd] === " " || text[modEnd] === "\t")) modEnd++;
      text = text.slice(0, modStart) + text.slice(modEnd);
    } else if (stmtStartOffset === 0) {
      text = text.replace(/^export\s+/, "");
    }
  }
  return text.trim();
}

function parseDtsModule(absPath: string): ParsedDtsModule {
  const src = readFileSync(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declsByName = new Map<string, HelperDeclRecord[]>();
  const importsByLocal = new Map<string, HelperImportBinding>();
  const importTypeRefs: { spec: string; name: string }[] = [];
  let contractNamespaceAlias: string | undefined;

  const pushDecl = (name: string, isValue: boolean, isType: boolean, node: ts.Statement): void => {
    const refs = new Set<string>();
    const nodeImportTypeRefs: { spec: string; name: string }[] = [];
    collectAstRefs(node, refs, nodeImportTypeRefs, sf);
    importTypeRefs.push(...nodeImportTypeRefs);
    const list = declsByName.get(name) ?? [];
    list.push({ name, isValue, isType, node, text: extractDeclText(sf, node, true), refs });
    declsByName.set(name, list);
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause) continue;
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        if (spec.endsWith("/spec/contracts.ts") || spec.endsWith("/spec/contracts.js")) {
          contractNamespaceAlias = clause.namedBindings.name.text;
        }
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const local = el.name.text;
          const orig = el.propertyName ? el.propertyName.text : local;
          importsByLocal.set(local, { orig, local, spec, isTypeOnly: Boolean(clause.isTypeOnly || el.isTypeOnly) });
        }
      }
      if (clause.name) {
        importsByLocal.set(clause.name.text, { orig: "default", local: clause.name.text, spec, isTypeOnly: Boolean(clause.isTypeOnly) });
      }
    } else if (ts.isInterfaceDeclaration(stmt) && stmt.name) {
      pushDecl(stmt.name.text, false, true, stmt);
    } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name) {
      pushDecl(stmt.name.text, false, true, stmt);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      pushDecl(stmt.name.text, true, false, stmt);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      pushDecl(stmt.name.text, true, true, stmt);
    } else if (ts.isEnumDeclaration(stmt) && stmt.name) {
      pushDecl(stmt.name.text, true, true, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) pushDecl(decl.name.text, true, false, stmt);
      }
    }
  }
  return { absPath, sf, declsByName, importsByLocal, importTypeRefs, ...(contractNamespaceAlias ? { contractNamespaceAlias } : {}) };
}

function resolveDtsImport(tmpDir: string, fromDtsAbs: string, spec: string):
  | { readonly kind: "contracts" }
  | { readonly kind: "subpath"; readonly entry: SubpathManifestEntry }
  | { readonly kind: "external"; readonly rewrittenSpec: string }
  | { readonly kind: "helper"; readonly absPath: string } {
  if (spec === "ts-floor") return { kind: "external", rewrittenSpec: "typescript" };
  if (!spec.startsWith(".")) return { kind: "external", rewrittenSpec: spec };
  const resolvedNoExt = toPosix(resolve(dirname(fromDtsAbs), spec)).replace(/\.(?:d\.ts|ts|js)$/, "");
  const relFromTmp = toPosix(relative(tmpDir, resolvedNoExt));
  const srcAbs = toPosix(resolve(ROOT, `${relFromTmp}.ts`));
  if (srcAbs === CONTRACTS_SRC || relFromTmp.endsWith("spec/contracts")) {
    return { kind: "contracts" };
  }
  const subpathMatch = SUBPATHS_MANIFEST.find((sp) => toPosix(resolve(ROOT, sp.src)) === srcAbs);
  if (subpathMatch) return { kind: "subpath", entry: subpathMatch };
  const helperDtsAbs = resolve(tmpDir, `${relFromTmp}.d.ts`);
  return { kind: "helper", absPath: helperDtsAbs };
}

/**
 * Emit self-contained `dist/*.d.ts` declarations for every subpath in `spec/data/subpaths.json`
 * via a single `tsc --declaration --emitDeclarationOnly` pass (ADR 0259, #792):
 * - Copies `spec/contracts.ts` -> `dist/contracts.d.ts`.
 * - Rewrites `../spec/contracts.ts` and sibling public subpath imports to relative `.js` specifiers.
 * - Rewrites `ts-floor` type imports to `typescript` (in `dist/ts-plugin.d.ts`).
 * - Strips bare side-effect imports (`./arrow.ts`, `./guide-packs.ts`).
 * - AST-shakes and inlines only referenced non-subpath internal helper declarations (with JSDoc preserved).
 */
function emitDeclarations(): void {
  // 1. Copy authoritative contracts as dist/contracts.d.ts (verified on TS 5.0 floor and TS 7.x current).
  const contractsSrc = readFileSync(resolve(ROOT, "spec/contracts.ts"), "utf8");
  const contractsDts = /(?:^|\n)export\s*\{\s*\};\s*$/.test(contractsSrc)
    ? contractsSrc
    : `${contractsSrc.trimEnd()}\nexport {};\n`;
  writeFileSync(resolve(DIST, "contracts.d.ts"), contractsDts);

  // 2. Emit raw declarations for all subpaths (and transitively imported internal helpers) in one tsc invocation.
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-dts-"));
  try {
    runRawTscDeclarations(tmpDir);
    const parsedCache = new Map<string, ParsedDtsModule>();
    const loadParsed = (absPath: string): ParsedDtsModule => {
      const key = resolve(absPath);
      let mod = parsedCache.get(key);
      if (!mod) {
        mod = parseDtsModule(key);
        parsedCache.set(key, mod);
      }
      return mod;
    };

    for (const sp of SUBPATHS_MANIFEST) {
      const entryDtsAbs = resolve(tmpDir, sp.src.replace(/\.ts$/, ".d.ts"));
      const entryMod = loadParsed(entryDtsAbs);
      const contractsSpec = relativeJsSpecifier(sp.distDts, CONTRACTS_DIST_JS);
      const sf = entryMod.sf;

      const entryContractNamed = new Set<string>();
      let entryContractNsAlias: string | undefined;
      const extraContractNamed = new Set<string>();
      const extraSubpathImports = new Map<string, Map<string, { readonly orig: string; readonly local: string; readonly isTypeOnly: boolean }>>();
      const extraExternalImports = new Map<string, Set<string>>();

      const emittedHelperKeys = new Set<string>();
      const helperDeclsOut: string[] = [];
      const helperAliasesOut = new Set<string>();
      const helperNameOwner = new Map<string, string>();
      const entryOwnDeclNames = new Set(entryMod.declsByName.keys());

      const recordContractBinding = (orig: string, local: string): void => {
        const specText = orig === local ? orig : `${orig} as ${local}`;
        if (!entryContractNamed.has(specText)) extraContractNamed.add(specText);
      };

      const recordSubpathBinding = (target: SubpathManifestEntry, orig: string, local: string, isTypeOnly: boolean): void => {
        const relSpec = relativeJsSpecifier(sp.distDts, target.distJs);
        let bucket = extraSubpathImports.get(relSpec);
        if (!bucket) {
          bucket = new Map();
          extraSubpathImports.set(relSpec, bucket);
        }
        const key = `${orig}::${local}`;
        const prev = bucket.get(key);
        if (!prev || (prev.isTypeOnly && !isTypeOnly)) {
          bucket.set(key, { orig, local, isTypeOnly });
        }
      };

      const inlineFromHelper = (helperAbs: string, origName: string, localAlias?: string): void => {
        if (helperAbs === resolve(entryDtsAbs)) return;
        const resolvedHelper = resolve(helperAbs);
        if (!existsSync(resolvedHelper)) {
          throw new Error(`Missing emitted helper declaration ${resolvedHelper} referenced by ${sp.subpath}`);
        }
        const hMod = loadParsed(resolvedHelper);
        const decls = hMod.declsByName.get(origName);
        if (!decls || decls.length === 0) {
          // Handle re-exported bindings inside helper modules (e.g. `export { X } from "./sub.ts"`).
          for (const st of hMod.sf.statements) {
            if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) && st.exportClause && ts.isNamedExports(st.exportClause)) {
              for (const el of st.exportClause.elements) {
                if (el.name.text === origName) {
                  const targetName = el.propertyName ? el.propertyName.text : el.name.text;
                  const target = resolveDtsImport(tmpDir, resolvedHelper, st.moduleSpecifier.text);
                  if (target.kind === "contracts") recordContractBinding(targetName, localAlias ?? origName);
                  else if (target.kind === "subpath") recordSubpathBinding(target.entry, targetName, localAlias ?? origName, Boolean(st.isTypeOnly || el.isTypeOnly));
                  else if (target.kind === "helper") inlineFromHelper(target.absPath, targetName, localAlias ?? origName);
                  return;
                }
              }
            }
          }
          const imported = hMod.importsByLocal.get(origName);
          if (imported) {
            const target = resolveDtsImport(tmpDir, resolvedHelper, imported.spec);
            if (target.kind === "contracts") recordContractBinding(imported.orig, localAlias ?? origName);
            else if (target.kind === "subpath") recordSubpathBinding(target.entry, imported.orig, localAlias ?? origName, imported.isTypeOnly);
            else if (target.kind === "helper") inlineFromHelper(target.absPath, imported.orig, localAlias ?? origName);
            return;
          }
          throw new Error(`Cannot locate declaration "${origName}" in ${resolvedHelper} for ${sp.subpath}`);
        }

        const declKey = `${resolvedHelper}::${origName}${localAlias && entryOwnDeclNames.has(origName) ? `::as::${localAlias}` : ""}`;
        const renamedToLocal = Boolean(localAlias && localAlias !== origName && entryOwnDeclNames.has(origName));
        const targetName = renamedToLocal ? localAlias! : origName;
        if (!emittedHelperKeys.has(declKey)) {
          emittedHelperKeys.add(declKey);
          const owner = helperNameOwner.get(targetName);
          if (owner && owner !== resolvedHelper) {
            throw new Error(`Name collision while inlining helper declaration "${targetName}" into ${sp.distDts}: ${owner} vs ${resolvedHelper}`);
          }
          if (!owner && entryOwnDeclNames.has(targetName)) {
            throw new Error(`Name collision between entry declaration and inlined helper "${targetName}" in ${sp.distDts} (${resolvedHelper})`);
          }
          helperNameOwner.set(targetName, resolvedHelper);

          for (const rec of decls) {
            for (const refName of rec.refs) {
              if (hMod.declsByName.has(refName)) {
                inlineFromHelper(resolvedHelper, refName);
              } else {
                const imp = hMod.importsByLocal.get(refName);
                if (imp) {
                  const target = resolveDtsImport(tmpDir, resolvedHelper, imp.spec);
                  if (target.kind === "contracts") {
                    recordContractBinding(imp.orig, imp.local);
                  } else if (target.kind === "subpath") {
                    recordSubpathBinding(target.entry, imp.orig, imp.local, imp.isTypeOnly);
                  } else if (target.kind === "helper") {
                    inlineFromHelper(target.absPath, imp.orig, imp.local !== imp.orig ? imp.local : undefined);
                  } else {
                    const specText = imp.orig === imp.local ? imp.orig : `${imp.orig} as ${imp.local}`;
                    const set = extraExternalImports.get(target.rewrittenSpec) ?? new Set<string>();
                    set.add(specText);
                    extraExternalImports.set(target.rewrittenSpec, set);
                  }
                }
              }
            }
            let rewrittenDeclText = rec.text.replace(
              /import\(["']([^"']+)["']\)\.([A-Za-z0-9_$]+)/g,
              (full, modSpec: string, memberName: string) => {
                const target = resolveDtsImport(tmpDir, resolvedHelper, modSpec);
                if (target.kind === "helper") {
                  inlineFromHelper(target.absPath, memberName);
                  return memberName;
                }
                if (target.kind === "contracts") {
                  recordContractBinding(memberName, memberName);
                  return memberName;
                }
                if (target.kind === "subpath") {
                  recordSubpathBinding(target.entry, memberName, memberName, true);
                  return memberName;
                }
                return full;
              },
            );
            if (renamedToLocal) {
              rewrittenDeclText = rewrittenDeclText.replace(
                new RegExp(`\\b((?:declare\\s+)?(?:function|const|let|var|class|interface|type|enum)\\s+)${origName}\\b`),
                `$1${targetName}`,
              );
            }
            helperDeclsOut.push(rewrittenDeclText);
          }
        }

        if (localAlias && localAlias !== origName && !renamedToLocal) {
          const hasVal = decls.some((d) => d.isValue);
          const hasType = decls.some((d) => d.isType);
          if (hasVal) helperAliasesOut.add(`declare const ${localAlias}: typeof ${origName};`);
          if (hasType) helperAliasesOut.add(`type ${localAlias} = ${origName};`);
        }
      };

      const entryBodyLines: string[] = [];
      const entryTopImports: string[] = [];

      // Collect all references in non-import/non-export entry statements so we only inline helper imports actually used.
      const usedEntryRefs = new Set<string>();
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt)) continue;
        if (ts.isExportDeclaration(stmt)) {
          if (!stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              usedEntryRefs.add(el.propertyName ? el.propertyName.text : el.name.text);
            }
          }
          continue;
        }
        const stmtImportRefs: { spec: string; name: string }[] = [];
        collectAstRefs(stmt, usedEntryRefs, stmtImportRefs, sf);
      }

      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text;
          const clause = stmt.importClause;
          // Strip bare side-effect imports (runtime side effects stay in dist/*.js).
          if (!clause) continue;
          const target = resolveDtsImport(tmpDir, entryDtsAbs, spec);
          if (target.kind === "contracts") {
            if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
              entryContractNsAlias = clause.namedBindings.name.text;
              entryTopImports.push(`import type * as ${entryContractNsAlias} from ${JSON.stringify(contractsSpec)};`);
            } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                const local = el.name.text;
                const orig = el.propertyName ? el.propertyName.text : local;
                const specText = orig === local ? orig : `${orig} as ${local}`;
                entryContractNamed.add(specText);
              }
            }
            continue;
          }
          if (target.kind === "external") {
            const rawText = extractDeclText(sf, stmt, false).replace(
              new RegExp(`(from\\s+["'])${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(["'])`),
              `$1${target.rewrittenSpec}$2`,
            );
            entryTopImports.push(rawText);
            continue;
          }
          if (target.kind === "subpath") {
            const relSpec = relativeJsSpecifier(sp.distDts, target.entry.distJs);
            if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                const local = el.name.text;
                const orig = el.propertyName ? el.propertyName.text : local;
                recordSubpathBinding(target.entry, orig, local, Boolean(clause.isTypeOnly || el.isTypeOnly));
              }
            } else {
              const rawText = extractDeclText(sf, stmt, false).replace(
                new RegExp(`(from\\s+["'])${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(["'])`),
                `$1${relSpec}$2`,
              );
              entryTopImports.push(rawText);
            }
            continue;
          }
          // Helper import: inline only symbols referenced by the entry module.
          if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const local = el.name.text;
              const orig = el.propertyName ? el.propertyName.text : local;
              if (usedEntryRefs.has(local)) {
                inlineFromHelper(target.absPath, orig, local !== orig ? local : undefined);
              }
            }
          }
          continue;
        }

        if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text;
          const target = resolveDtsImport(tmpDir, entryDtsAbs, spec);
          if (target.kind === "contracts") {
            const rewritten = extractDeclText(sf, stmt, false).replace(
              new RegExp(`(from\\s+["'])${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(["'])`),
              `$1${contractsSpec}$2`,
            );
            entryBodyLines.push(rewritten);
            continue;
          }
          if (target.kind === "subpath") {
            const relSpec = relativeJsSpecifier(sp.distDts, target.entry.distJs);
            const rewritten = extractDeclText(sf, stmt, false).replace(
              new RegExp(`(from\\s+["'])${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(["'])`),
              `$1${relSpec}$2`,
            );
            entryBodyLines.push(rewritten);
            continue;
          }
          if (target.kind === "helper" && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            const elems: string[] = [];
            for (const el of stmt.exportClause.elements) {
              const exported = el.name.text;
              const orig = el.propertyName ? el.propertyName.text : exported;
              inlineFromHelper(target.absPath, orig);
              const prefix = !stmt.isTypeOnly && el.isTypeOnly ? "type " : "";
              elems.push(orig === exported ? `${prefix}${exported}` : `${prefix}${orig} as ${exported}`);
            }
            const kw = stmt.isTypeOnly ? "export type" : "export";
            entryBodyLines.push(`${kw} { ${elems.join(", ")} };`);
            continue;
          }
        }

        entryBodyLines.push(extractDeclText(sf, stmt, false));
      }

      const mergedContracts = [...new Set([...entryContractNamed, ...extraContractNamed])].sort();
      const contractImportLines: string[] = [];
      if (mergedContracts.length > 0) {
        contractImportLines.push(`import type {\n${mergedContracts.map((s) => `  ${s},`).join("\n")}\n} from ${JSON.stringify(contractsSpec)};`);
      }

      const subpathImportLines: string[] = [];
      for (const [relSpec, map] of [...extraSubpathImports.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const items = [...map.values()]
          .sort((a, b) => a.orig.localeCompare(b.orig) || a.local.localeCompare(b.local))
          .map((item) => {
            const specText = item.orig === item.local ? item.orig : `${item.orig} as ${item.local}`;
            return item.isTypeOnly ? `type ${specText}` : specText;
          });
        const allType = [...map.values()].every((item) => item.isTypeOnly);
        if (allType) {
          const clean = [...map.values()]
            .sort((a, b) => a.orig.localeCompare(b.orig) || a.local.localeCompare(b.local))
            .map((item) => (item.orig === item.local ? item.orig : `${item.orig} as ${item.local}`));
          subpathImportLines.push(`import type { ${clean.join(", ")} } from ${JSON.stringify(relSpec)};`);
        } else {
          subpathImportLines.push(`import { ${items.join(", ")} } from ${JSON.stringify(relSpec)};`);
        }
      }

      const externalImportLines: string[] = [];
      for (const [extSpec, names] of [...extraExternalImports.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        externalImportLines.push(`import type { ${[...names].sort().join(", ")} } from ${JSON.stringify(extSpec)};`);
      }

      const sections = [
        ...entryTopImports,
        ...contractImportLines,
        ...subpathImportLines,
        ...externalImportLines,
        ...helperDeclsOut,
        ...[...helperAliasesOut].sort(),
        ...entryBodyLines,
      ].filter((s) => s.trim().length > 0);

      const rawFinal = `${sections.join("\n\n")}\n`;
      const finalDts = /(?:^|\n)export\s*\{\s*\};\s*$/.test(rawFinal) ? rawFinal : `${rawFinal}export {};\n`;

      // Verify zero dangling internal or devDep imports remain in emitted dist/*.d.ts.
      const allowedSubpathSpecs = new Set([
        contractsSpec,
        ...SUBPATHS_MANIFEST.map((other) => relativeJsSpecifier(sp.distDts, other.distJs)),
        ...(sp.subpath === "./ts-plugin" ? ["typescript"] : []),
      ]);
      for (const m of finalDts.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
        if (!allowedSubpathSpecs.has(m[1]!)) {
          throw new Error(`Unexpected import ${JSON.stringify(m[1])} in emitted ${sp.distDts}`);
        }
      }
      if (sp.kind === "pack" && !finalDts.includes("/**")) {
        throw new Error(`Expected preserved JSDoc comments in emitted ${sp.distDts}`);
      }

      const outAbs = resolve(ROOT, sp.distDts);
      mkdirSync(dirname(outAbs), { recursive: true });
      writeFileSync(outAbs, finalDts, "utf8");
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Keep `import "./arrow.ts"` inside `src/index.ts` and `src/io.ts` as an explicit `import "./arrow.js"`
 * edge in `dist/`, and keep `dist/cli.js` importing root subpath entry points directly so `cli.js`
 * shares `Fr`/`ChdfError` chunks with `index.js` without duplicating modules.
 */
const CLI_ROOT_SUBPATHS: Readonly<Record<string, string>> = Object.fromEntries(
  SUBPATHS_MANIFEST.filter((sp) => !sp.cjsRequire && sp.subpath !== "." && sp.subpath !== "./arrow").map((sp) => [
    `./${sp.src.replace(/^src\//, "")}`,
    `./${sp.distJs.replace(/^dist\//, "")}`,
  ]),
);

const preserveArrowSideEffectPlugin: Plugin = {
  name: "preserve-arrow-side-effect",
  setup(b) {
    b.onResolve({ filter: /^\.\/arrow\.ts$/ }, (args) =>
      args.importer.endsWith("/src/index.ts") ||
      args.importer.endsWith("\\src\\index.ts") ||
      args.importer.endsWith("/src/io.ts") ||
      args.importer.endsWith("\\src\\io.ts")
        ? { path: "./arrow.js", external: true }
        : null,
    );
    b.onResolve({ filter: /^\.\/[A-Za-z0-9_/-]+\.ts$/ }, (args) => {
      if (args.path === "./ddl.ts" && (args.importer.endsWith("/src/chdb.ts") || args.importer.endsWith("\\src\\chdb.ts"))) {
        return { path: "./ddl.js", external: true };
      }
      const isCliModule =
        args.importer.endsWith("/src/cli.ts") ||
        args.importer.endsWith("\\src\\cli.ts") ||
        args.importer.endsWith("/src/dev.ts") ||
        args.importer.endsWith("\\src\\dev.ts") ||
        args.importer.endsWith("/src/explore.ts") ||
        args.importer.endsWith("\\src\\explore.ts") ||
        args.importer.endsWith("/src/audience-cli.ts") ||
        args.importer.endsWith("\\src\\audience-cli.ts");
      if (!isCliModule) return null;
      const mapped = CLI_ROOT_SUBPATHS[args.path];
      return mapped ? { path: mapped, external: true } : null;
    });
  },
};

const SEALED_FORBIDDEN_COMPILER = [
  "src/sql.ts",
  "src/bind.ts",
  "src/frame.ts",
  "src/expr.ts",
  "src/formula.ts",
  "src/load.ts",
  "src/catalog.ts",
  "src/source.ts",
  "src/model.ts",
  "src/local.ts",
  "src/io.ts",
] as const;

export async function buildDist(): Promise<{
  readonly files: readonly string[];
  readonly sealedCompilerFree: boolean;
  readonly sealedArrowFree: boolean;
}> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  // 1. Shared ESM build (\`splitting: true\` shares singletons like Fr, ChdfError & codec registry
  //    across every subpath AND \`dist/cli.js\`, #414).
  const shared = await build({
    entryPoints: {
      ...Object.fromEntries(
        SUBPATHS_MANIFEST.filter((sp) => !sp.cjsRequire).map((sp) => [
          sp.distJs.replace(/^dist\//, "").replace(/\.js$/, ""),
          resolve(ROOT, sp.src),
        ]),
      ),
      cli: resolve(ROOT, "src/cli.ts"),
    },
    outdir: DIST,
    chunkNames: "chunks/[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*", "chdb"],
    plugins: [
      preserveArrowSideEffectPlugin,
      guideTypesTrimPlugin,
      wkGeoJsonStubPlugin,
      {
        name: "hyparquet-browser-entry",
        setup(b) {
          b.onResolve({ filter: /^hyparquet$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet/src/index.js"),
          }));
          b.onResolve({ filter: /^hyparquet-writer$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet-writer/src/index.js"),
          }));
        },
      },
      {
        name: "hyparquet-compressors-alias",
        setup(b) {
          const compressPath = resolve(ROOT, "src/compress.ts");
          const errorsPath = resolve(ROOT, "src/errors.ts");
          b.onResolve({ filter: /^hyparquet-compressors$/ }, () => ({
            path: "pure-ts",
            namespace: "chdf-edge-codecs",
          }));
          b.onLoad({ filter: /.*/, namespace: "chdf-edge-codecs" }, () => ({
            resolveDir: resolve(ROOT, "src"),
            loader: "js",
            contents: [
              `import { decodeLz4Block, decodeLz4Hadoop, decodeZstd, gunzipSync, inflateAvroDeflate } from ${JSON.stringify(compressPath)};`,
              `import { fail } from ${JSON.stringify(errorsPath)};`,
              `export const decompressZstd = (input, outputLength) => decodeZstd(input, outputLength);`,
              `export const decompressLz4 = (input, outputLength) => decodeLz4Hadoop(input, outputLength);`,
              `export const decompressLz4Raw = (input, outputLength) => decodeLz4Block(input, outputLength);`,
              `export const decompressGzip = (input, outputLength) => gunzipSync(input, outputLength !== undefined ? { maxOutputBytes: outputLength } : undefined);`,
              `export const decompressBrotli = () => fail("E-CAPABILITY", "BROTLI decompression is unavailable in the pure-JS edge bundle; escalate to ClickHouse via adaptiveExecute().");`,
              `export const decompressSnappy = () => fail("E-CAPABILITY", "Use hyparquet built-in pure-JS SNAPPY instead of Wasm hysnappy.");`,
              `export const gunzip = (input) => inflateAvroDeflate(input);`,
              `export const compressors = Object.freeze({ ZSTD: decompressZstd, LZ4_RAW: decompressLz4Raw, LZ4: decompressLz4, GZIP: decompressGzip, BROTLI: decompressBrotli });`,
            ].join("\n"),
          }));
        },
      },
    ],
    sourcemap: true,
    metafile: true,
    logLevel: "warning",
  });
  chmodSync(resolve(DIST, "cli.js"), 0o755);

  // 2. TypeScript Language Service Plugin (`@chdf/chdf/ts-plugin`, both ESM and CJS for tsserver).
  await build({
    entryPoints: [resolve(ROOT, "src/ts-plugin.ts")],
    outfile: resolve(DIST, "ts-plugin.js"),
    bundle: true,
    format: "esm",
    target: "node22",
    platform: "node",
    external: ["node:*", "typescript"],
    sourcemap: true,
    logLevel: "warning",
  });
  await build({
    entryPoints: [resolve(ROOT, "src/ts-plugin.ts")],
    outfile: resolve(DIST, "ts-plugin.cjs"),
    bundle: true,
    format: "cjs",
    target: "node22",
    platform: "node",
    external: ["node:*", "typescript"],
    footer: { js: "module.exports = Object.assign(module.exports.default, module.exports);" },
    sourcemap: true,
    logLevel: "warning",
  });

  // 3. Declarations (`dist/*.d.ts`).
  emitDeclarations();

  // Verify `dist/sealed.js` and its transitive chunk imports contain zero compiler modules,
  // zero Arrow/Flechette modules, and zero `node:*` built-ins; and `dist/index.js` contains zero `node:*` built-ins.
  const outputs = shared.metafile.outputs;
  const walkGraph = (entry: string): { readonly inputs: Set<string>; readonly externals: Set<string> } => {
    const visited = new Set<string>();
    const inputs = new Set<string>();
    const externals = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const meta = outputs[cur];
      if (!meta) continue;
      for (const inp of Object.keys(meta.inputs)) inputs.add(inp);
      for (const imp of meta.imports) {
        if (imp.kind === "import-statement") {
          if (imp.external) externals.add(imp.path);
          else queue.push(imp.path);
        }
      }
    }
    return { inputs, externals };
  };

  let sealedCompilerFree = true;
  let sealedArrowFree = true;
  for (const sp of SUBPATHS_MANIFEST) {
    if (sp.isolation.length === 0 || sp.cjsRequire) continue;
    const g = walkGraph(sp.distJs);
    for (const rule of sp.isolation) {
      switch (rule) {
        case "no-node": {
          const bad = [...g.externals].filter((p) => p.startsWith("node:") || p === "fs");
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in Node built-ins: ${bad.join(", ")}`);
          break;
        }
        case "no-compiler": {
          const bad = [...g.inputs].filter((inp) => SEALED_FORBIDDEN_COMPILER.some((mod) => inp.endsWith(mod)));
          if (sp.subpath === "./sealed" && bad.length > 0) sealedCompilerFree = false;
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in compiler modules: ${bad.join(", ")}`);
          break;
        }
        case "no-arrow": {
          const bad = [
            ...[...g.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
            ...[...g.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
          ];
          if (sp.subpath === "./sealed" && bad.length > 0) sealedArrowFree = false;
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in Arrow/Flechette modules: ${bad.join(", ")}`);
          break;
        }
        case "no-react": {
          const bad = [
            ...[...g.externals].filter((p) => /^react($|\/)/.test(p)),
            ...[...g.inputs].filter((inp) => /node_modules\/react/.test(inp)),
          ];
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in React runtime: ${bad.join(", ")}`);
          break;
        }
        case "no-hyparquet-compressors": {
          const bad = [...g.inputs].filter((inp) => /hyparquet-compressors/i.test(inp));
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in hyparquet-compressors: ${bad.join(", ")}`);
          break;
        }
        case "no-hyparquet": {
          const bad = [...g.inputs].filter((inp) => /hyparquet/i.test(inp));
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in hyparquet modules: ${bad.join(", ")}`);
          break;
        }
        case "no-compressor-wasm": {
          const bad = [...g.inputs].filter((inp) => /hyparquet-compressors|hysnappy|fzstd|wasm/i.test(inp));
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in forbidden compressor/Wasm modules: ${bad.join(", ")}`);
          break;
        }
        case "no-aws-sdk": {
          const bad = [
            ...[...g.inputs].filter((inp) => /@aws-sdk/i.test(inp)),
            ...[...g.externals].filter((p) => /@aws-sdk/i.test(p)),
          ];
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in @aws-sdk modules: ${bad.join(", ")}`);
          break;
        }
        case "no-lake": {
          const bad = [...g.inputs].filter((inp) => /hyparquet|icebird/i.test(inp));
          if (bad.length > 0) throw new Error(`${sp.distJs} pulled in hyparquet/icebird modules: ${bad.join(", ")}`);
          break;
        }
        default:
          throw new Error(`Unknown isolation rule ${JSON.stringify(rule)} for ${sp.subpath} in spec/data/subpaths.json`);
      }
    }
  }

  return { files: Object.keys(outputs), sealedCompilerFree, sealedArrowFree };
}

/** Extract runtime value export names from a `.d.ts` file (ignoring `export type` and `interface`/`type` declarations). */
function collectDtsValueExports(dtsPath: string, seen = new Set<string>()): Set<string> {
  const abs = resolve(dtsPath);
  if (seen.has(abs)) return new Set();
  seen.add(abs);
  const src = readFileSync(abs, "utf8");
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  const hasMod = (node: ts.HasModifiers, kind: ts.SyntaxKind): boolean =>
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
      }
    } else if (ts.isFunctionDeclaration(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      if (hasMod(stmt, ts.SyntaxKind.DefaultKeyword)) names.add("default");
      else if (stmt.name) names.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      if (hasMod(stmt, ts.SyntaxKind.DefaultKeyword)) names.add("default");
      else if (stmt.name) names.add(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      names.add(stmt.name.text);
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      names.add("default");
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly) names.add(el.name.text);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = stmt.moduleSpecifier.text.replace(/\.js$/, ".d.ts");
        for (const n of collectDtsValueExports(resolve(abs, "..", target), seen)) names.add(n);
      }
    }
  }
  return names;
}

function hasTopLevelAwait(node: ts.Node): boolean {
  if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && Boolean(node.awaitModifier))) {
    return true;
  }
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
    return false;
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && hasTopLevelAwait(child)) found = true;
  });
  return found;
}

function collectJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(abs));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(abs);
  }
  return out;
}

export interface DtsParityPair {
  readonly label: string;
  readonly rawDts: string;
  readonly distDts: string;
}

/**
 * Verify exported value/type symbol sets, interface property keys (catching `unknown` widening),
 * literal union constituents, and call-signature arities match 1:1 between raw `tsc`-emitted `src/*.d.ts`
 * and published `dist/*.d.ts` (ADR 0259, #792).
 */
export function verifyDtsParity(pairs?: readonly DtsParityPair[]): { readonly checked: number; readonly problems: readonly string[] } {
  const tmpRaw = pairs ? undefined : mkdtempSync(join(tmpdir(), "chdf-parity-raw-"));
  try {
    let activePairs: readonly DtsParityPair[];
    if (pairs) {
      activePairs = pairs;
    } else {
      runRawTscDeclarations(tmpRaw!);
      activePairs = SUBPATHS_MANIFEST.map((sp) => ({
        label: sp.subpath,
        rawDts: resolve(tmpRaw!, sp.src.replace(/\.ts$/, ".d.ts")),
        distDts: resolve(ROOT, sp.distDts),
      }));
    }

    const rootNames = [...new Set(activePairs.flatMap((p) => [resolve(p.rawDts), resolve(p.distDts)]))];
    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: ["node"],
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    };
    const toPosix = (p: string): string => p.replaceAll("\\", "/");
    const distPosix = toPosix(DIST);
    const tmpRawPosix = tmpRaw ? toPosix(tmpRaw) : undefined;
    const baseHost = ts.createCompilerHost(compilerOptions);
    const contractsAbs = resolve(ROOT, "spec/contracts.ts");
    const host: ts.CompilerHost = {
      ...baseHost,
      resolveModuleNames(moduleNames, containingFile, _reusedNames, redirectedReference, options) {
        const containingPosix = toPosix(containingFile);
        return moduleNames.map((spec) => {
          if (spec.endsWith("/spec/contracts.ts") || spec.endsWith("/spec/contracts.js")) {
            return { resolvedFileName: contractsAbs, isExternalLibraryImport: false, extension: ts.Extension.Ts };
          }
          if (containingPosix.startsWith(distPosix) && (spec === "./contracts.js" || spec === "../contracts.js")) {
            return { resolvedFileName: contractsAbs, isExternalLibraryImport: false, extension: ts.Extension.Ts };
          }
          if (spec === "ts-floor" || spec === "typescript") {
            return { resolvedFileName: resolve(ROOT, "node_modules/ts-floor/lib/typescript.d.ts"), isExternalLibraryImport: true, extension: ts.Extension.Dts };
          }
          if (tmpRawPosix && containingPosix.startsWith(tmpRawPosix) && spec.startsWith(".")) {
            const targetNoExt = resolve(dirname(containingFile), spec).replace(/\.(?:ts|js|d\.ts)$/, "");
            const dtsCandidate = `${targetNoExt}.d.ts`;
            if (existsSync(dtsCandidate)) {
              return { resolvedFileName: dtsCandidate, isExternalLibraryImport: false, extension: ts.Extension.Dts };
            }
          }
          return ts.resolveModuleName(spec, containingFile, options, baseHost, undefined, redirectedReference).resolvedModule;
        });
      },
    };
    const program = ts.createProgram(rootNames, compilerOptions, host);
    const checker = program.getTypeChecker();
    const problems: string[] = [];

    const unwrapAlias = (sym: ts.Symbol): ts.Symbol =>
      sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;

    const splitExports = (sf: ts.SourceFile): { readonly values: Map<string, ts.Symbol>; readonly types: Map<string, ts.Symbol> } => {
      const modSym = checker.getSymbolAtLocation(sf);
      const values = new Map<string, ts.Symbol>();
      const types = new Map<string, ts.Symbol>();
      if (!modSym) return { values, types };
      for (const exp of checker.getExportsOfModule(modSym)) {
        const name = exp.getName();
        if (name === "__export") continue;
        const target = unwrapAlias(exp);
        if (target.flags & ts.SymbolFlags.Value) values.set(name, target);
        if (target.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) {
          types.set(name, target);
        }
      }
      return { values, types };
    };

    const isUnknown = (t: ts.Type): boolean => (t.flags & ts.TypeFlags.Unknown) !== 0;
    const isAny = (t: ts.Type): boolean => (t.flags & ts.TypeFlags.Any) !== 0;
    const literalValuesOf = (t: ts.Type): readonly string[] | null => {
      if (!t.isUnion()) return null;
      const out: string[] = [];
      for (const m of t.types) {
        if (m.isStringLiteral()) out.push(`s:${m.value}`);
        else if (m.isNumberLiteral()) out.push(`n:${m.value}`);
        else if (m.flags & ts.TypeFlags.BooleanLiteral) out.push(`b:${checker.typeToString(m)}`);
        else return null;
      }
      return out.sort();
    };
    const isPlainObjType = (t: ts.Type): boolean =>
      !isUnknown(t) &&
      !isAny(t) &&
      !t.isUnion() &&
      (t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0 &&
      t.getCallSignatures().length === 0;

    const normPropName = (n: string): string => n.replace(/^(__@[^@]+)@\d+$/, "$1");
    const propMapOf = (t: ts.Type): Map<string, ts.Symbol> => {
      const map = new Map<string, ts.Symbol>();
      for (const p of t.getProperties()) map.set(normPropName(p.name), p);
      return map;
    };

    for (const pair of activePairs) {
      const rawSf = program.getSourceFile(resolve(pair.rawDts));
      const distSf = program.getSourceFile(resolve(pair.distDts));
      if (!rawSf || !distSf) {
        problems.push(`${pair.label}: failed to load ${!rawSf ? pair.rawDts : pair.distDts} in TypeChecker`);
        continue;
      }
      const rawExp = splitExports(rawSf);
      const distExp = splitExports(distSf);

      const missingVals = [...rawExp.values.keys()].filter((n) => !distExp.values.has(n)).sort();
      const extraVals = [...distExp.values.keys()].filter((n) => !rawExp.values.has(n)).sort();
      if (missingVals.length) problems.push(`${pair.label}: missing value exports in dist .d.ts: [${missingVals.join(", ")}]`);
      if (extraVals.length) problems.push(`${pair.label}: extra value exports in dist .d.ts: [${extraVals.join(", ")}]`);

      const missingTypes = [...rawExp.types.keys()].filter((n) => !distExp.types.has(n)).sort();
      const extraTypes = [...distExp.types.keys()].filter((n) => !rawExp.types.has(n)).sort();
      if (missingTypes.length) problems.push(`${pair.label}: missing type exports in dist .d.ts: [${missingTypes.join(", ")}]`);
      if (extraTypes.length) problems.push(`${pair.label}: extra type exports in dist .d.ts: [${extraTypes.join(", ")}]`);

      // Type shape checks (properties, unknown widening, literal unions)
      for (const [name, rawSym] of rawExp.types) {
        const distSym = distExp.types.get(name);
        if (!distSym) continue;
        const rawT = checker.getDeclaredTypeOfSymbol(rawSym);
        const distT = checker.getDeclaredTypeOfSymbol(distSym);
        if (isUnknown(rawT) !== isUnknown(distT)) {
          problems.push(`${pair.label}: type "${name}" unknown mismatch (src=${checker.typeToString(rawT)}, dist=${checker.typeToString(distT)})`);
          continue;
        }
        const rawLits = literalValuesOf(rawT);
        const distLits = literalValuesOf(distT);
        if (rawLits || distLits) {
          if (JSON.stringify(rawLits) !== JSON.stringify(distLits)) {
            problems.push(`${pair.label}: literal union "${name}" drifted (src=${checker.typeToString(rawT)}, dist=${checker.typeToString(distT)})`);
          }
          continue;
        }
        if (rawT.isUnion() && distT.isUnion() && rawT.types.length !== distT.types.length) {
          problems.push(`${pair.label}: union "${name}" member count drifted (src=${rawT.types.length}, dist=${distT.types.length})`);
          continue;
        }
        if (isPlainObjType(rawT) && isPlainObjType(distT)) {
          const rawMap = propMapOf(rawT);
          const distMap = propMapOf(distT);
          const rawProps = [...rawMap.keys()].sort();
          const distProps = [...distMap.keys()].sort();
          if (JSON.stringify(rawProps) !== JSON.stringify(distProps)) {
            const miss = rawProps.filter((k) => !distMap.has(k));
            const extra = distProps.filter((k) => !rawMap.has(k));
            problems.push(
              `${pair.label}: type "${name}" properties drifted` +
                (miss.length ? ` missing=[${miss.join(", ")}]` : "") +
                (extra.length ? ` extra=[${extra.join(", ")}]` : ""),
            );
          } else {
            for (const propName of rawProps) {
              const rp = rawMap.get(propName);
              const dp = distMap.get(propName);
              if (!rp || !dp) continue;
              const rt = checker.getTypeOfSymbolAtLocation(rp, rawSf);
              const dt = checker.getTypeOfSymbolAtLocation(dp, distSf);
              if (!isUnknown(rt) && isUnknown(dt)) {
                problems.push(`${pair.label}: property "${name}.${propName}" widened to unknown in dist .d.ts (src=${checker.typeToString(rt)})`);
              } else if (isUnknown(rt) && !isUnknown(dt)) {
                problems.push(`${pair.label}: property "${name}.${propName}" narrowed from unknown in dist .d.ts (dist=${checker.typeToString(dt)})`);
              }
            }
          }
        }
      }

      // Value signature & namespace shape checks
      for (const [name, rawSym] of rawExp.values) {
        const distSym = distExp.values.get(name);
        if (!distSym) continue;
        const rawT = checker.getTypeOfSymbolAtLocation(rawSym, rawSf);
        const distT = checker.getTypeOfSymbolAtLocation(distSym, distSf);
        const rawSigs = rawT.getCallSignatures().map((s) => s.parameters.length).sort((a, b) => a - b);
        const distSigs = distT.getCallSignatures().map((s) => s.parameters.length).sort((a, b) => a - b);
        if (JSON.stringify(rawSigs) !== JSON.stringify(distSigs)) {
          problems.push(`${pair.label}: value "${name}" call signature arities drifted (src=[${rawSigs.join(",")}], dist=[${distSigs.join(",")}])`);
        }
        if (rawSigs.length === 0 && isPlainObjType(rawT) && isPlainObjType(distT)) {
          const rawMap = propMapOf(rawT);
          const distMap = propMapOf(distT);
          const rawProps = [...rawMap.keys()].sort();
          const distProps = [...distMap.keys()].sort();
          if (JSON.stringify(rawProps) !== JSON.stringify(distProps)) {
            const miss = rawProps.filter((k) => !distMap.has(k));
            const extra = distProps.filter((k) => !rawMap.has(k));
            problems.push(
              `${pair.label}: value "${name}" properties drifted` +
                (miss.length ? ` missing=[${miss.join(", ")}]` : "") +
                (extra.length ? ` extra=[${extra.join(", ")}]` : ""),
            );
          }
        }
      }
    }
    return { checked: activePairs.length, problems };
  } finally {
    if (tmpRaw) rmSync(tmpRaw, { recursive: true, force: true });
  }
}

/**
 * Verify built `dist/` artifacts (#376, #414, #499, #792):
 * 1. Exact runtime-to-`.d.ts` export parity across every `package.json` subpath export, plus `default`/`require` export validity.
 * 2. Exact `src/*.ts <-> dist/*.d.ts` exported value+type symbol sets, property keys, literal unions, and call arities.
 * 3. Zero top-level `await` across all built `dist/` `.js` modules so Node >= 22.18 `require(esm)` succeeds.
 * 4. Module scoping (`export {};`) on `dist/contracts.d.ts` and `dist/packs/*.d.ts`.
 * 5. `dist/cli.js` executable shebang, permissions, and shared chunks with `dist/index.js`.
 * 6. Type-check ESM and CommonJS consumers (`module: "NodeNext"` and `module: "CommonJS"`) on both TS 5.0 and TS 7.x.
 */
export async function verifyDist(): Promise<{ readonly subpathsChecked: number }> {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as {
    readonly exports: Readonly<
      Record<string, { readonly types: string; readonly import: string; readonly default?: string; readonly require?: string }>
    >;
  };

  let subpathsChecked = 0;
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (subpath === "./ts-plugin") {
      if (!target.require || !existsSync(resolve(ROOT, target.require))) {
        throw new Error(`Export ${subpath} must provide an existing "require" target (got ${JSON.stringify(target.require)}).`);
      }
    } else if (target.default !== target.import) {
      throw new Error(
        `Export ${subpath} must set "default" equal to "import" (${JSON.stringify(target.import)}), got ${JSON.stringify(target.default)}.`,
      );
    }

    const jsPath = resolve(ROOT, target.import);
    const dtsPath = resolve(ROOT, target.types);
    const mod = (await import(`${pathToFileURL(jsPath).href}?verify=${Date.now()}`)) as Record<string, unknown>;
    const runtimeNames = new Set(Object.keys(mod));
    const dtsNames = collectDtsValueExports(dtsPath);

    const missingInDts = [...runtimeNames].filter((n) => !dtsNames.has(n)).sort();
    const extraInDts = [...dtsNames].filter((n) => !runtimeNames.has(n)).sort();
    if (missingInDts.length > 0 || extraInDts.length > 0) {
      throw new Error(
        `Export parity mismatch for ${subpath} (${target.import} vs ${target.types}):` +
          (missingInDts.length ? ` missing in .d.ts: [${missingInDts.join(", ")}]` : "") +
          (extraInDts.length ? ` missing at runtime: [${extraInDts.join(", ")}]` : ""),
      );
    }
    subpathsChecked++;
  }

  const parity = verifyDtsParity();
  if (parity.problems.length > 0) {
    throw new Error(`Declaration type-parity verification failed (${parity.problems.length} problem(s)):\n${parity.problems.join("\n")}`);
  }

  for (const jsFile of collectJsFiles(DIST)) {
    const srcText = readFileSync(jsFile, "utf8");
    const sf = ts.createSourceFile(jsFile, srcText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (hasTopLevelAwait(sf)) {
      throw new Error(`Built module ${jsFile} contains top-level await, which breaks Node CJS require().`);
    }
  }

  for (const rel of ["contracts.d.ts", ...PACK_NAMES.map((n) => `packs/${n}.d.ts`)]) {
    const text = readFileSync(resolve(DIST, rel), "utf8");
    if (!/(?:^|\n)export\s*\{\s*\};\s*$/.test(text)) {
      throw new Error(`dist/${rel} must end with \`export {};\` so internal helper types do not leak.`);
    }
  }

  const cliPath = resolve(DIST, "cli.js");
  const cliText = readFileSync(cliPath, "utf8");
  if (!cliText.startsWith("#!/usr/bin/env node\n")) {
    throw new Error("dist/cli.js must start with #!/usr/bin/env node");
  }
  if (process.platform !== "win32" && (statSync(cliPath).mode & 0o111) === 0) {
    throw new Error("dist/cli.js must have executable permission bits (0755)");
  }
  if (!cliText.includes("./chunks/")) {
    throw new Error("dist/cli.js must import shared chunks from ./chunks/ to share Fr and ChdfError with dist/index.js");
  }
  if (/\bclass\s+(?:Fr|ChdfError)\b/.test(cliText)) {
    throw new Error("dist/cli.js must not bundle a private copy of Fr or ChdfError");
  }

  const guideText = readFileSync(resolve(DIST, "guide.js"), "utf8");
  if (guideText.includes('"binary":') || guideText.includes('"unary":')) {
    throw new Error("dist/guide.js must not bundle unused types.binary / types.unary tables");
  }

  // Verify published `dist/packs/*.js` tree-shaking (#668): single-export imports must eliminate
  // unused sibling registrations and keep `{ sharpe }` within the 40 KB gzip ceiling.
  await verifyPackTreeShaking(ROOT);

  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-verify-dts-"));
  try {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "verify-dts", type: "module" }), "utf8");
    const indexSpecifier = resolve(DIST, "index.js").replace(/\\/g, "/");
    const chdbSpecifier = resolve(DIST, "chdb.js").replace(/\\/g, "/");
    const sealedSpecifier = resolve(DIST, "sealed.js").replace(/\\/g, "/");
    const sealSpecifier = resolve(DIST, "seal.js").replace(/\\/g, "/");
    const sourcesSpecifier = resolve(DIST, "sources.js").replace(/\\/g, "/");
    const ioSpecifier = resolve(DIST, "io.js").replace(/\\/g, "/");
    const mcpSpecifier = resolve(DIST, "mcp.js").replace(/\\/g, "/");
    const ddlSpecifier = resolve(DIST, "ddl.js").replace(/\\/g, "/");
    const reactSpecifier = resolve(DIST, "react.js").replace(/\\/g, "/");
    const parquetSpecifier = resolve(DIST, "parquet.js").replace(/\\/g, "/");
    const mosaicSpecifier = resolve(DIST, "mosaic.js").replace(/\\/g, "/");
    const ossieSpecifier = resolve(DIST, "ossie.js").replace(/\\/g, "/");
    const contractsSpecifier = resolve(DIST, "contracts-odcs.js").replace(/\\/g, "/");
    const audienceSpecifier = resolve(DIST, "audience.js").replace(/\\/g, "/");
    const lakeSpecifier = resolve(DIST, "lake.js").replace(/\\/g, "/");
    const receiptSpecifier = resolve(DIST, "receipt.js").replace(/\\/g, "/");
    const geoSpecifier = resolve(DIST, "geo.js").replace(/\\/g, "/");
    const qfSpecifier = resolve(DIST, "packs/qf.js").replace(/\\/g, "/");
    writeFileSync(
      join(tmpDir, "check.ts"),
      `import { now, ChdfError, tableRef, t, count, semanticOverlay, type AnyConnection, type Catalog, type ColType, type Connection, type TArray, type TFloat, type TInt, type TStr, type Table } from ${JSON.stringify(indexSpecifier)};
import type { ChdbModuleLike, ChdbSessionLike, ChdbTransportOptions, ConnectLocalOptions, LocalConnection } from ${JSON.stringify(chdbSpecifier)};
import { createExploreHandler, createHybridPreaggConnector, requestToSearchParams, searchParamsToRequest } from ${JSON.stringify(mosaicSpecifier)};
import { fromOssie, toOssie, type OssieDocument, type OssieImportResult } from ${JSON.stringify(ossieSpecifier)};
import { compileDataChecks, fromOdcs, runDataChecks, toOdcs, type DataCheck, type DataCheckReport, type OdcsDocument, type OdcsImportResult } from ${JSON.stringify(contractsSpecifier)};
import { defineAudienceView, defineChdfExploreElement, renderAudienceHtml, type AudienceView, type AudienceViewSpec, type DefineChdfExploreResult, type RenderAudienceOptions } from ${JSON.stringify(audienceSpecifier)};
import { adaptiveExecute, openIcebergTable, type AdaptiveExecuteResult, type IcebergLocalFrame, type IcebergScanStats } from ${JSON.stringify(lakeSpecifier)};
import { GENESIS_RECEIPT_HASH, canonicalJson, createReceipt, createReceiptAsync, createReceiptLedger, hashPayload, verifyReceipt, verifyReceiptAsync, verifyReceiptChain, verifyReceiptChainAsync, type AnalyticalReceipt, type ReceiptChainVerificationResult, type ReceiptLedger, type ReceiptVerificationResult } from ${JSON.stringify(receiptSpecifier)};
import { geoBboxFilter, guardCoords, lonLatToTile, parseWkb, parseWkt, safeToH3, slippyTileBbox, toWkb, toWkt, type GeoJsonGeometry } from ${JSON.stringify(geoSpecifier)};
import {
  createSealedClient,
  createSealedHandler,
  migrateManifest,
  signManifest,
  verifyManifest,
  verifyManifestSignature,
  type CorsOptions,
  type EndpointSpec,
  type EndpointSpecInput,
  type ManifestSignature,
  type SealedAuthorizeResult,
  type SealedClient,
  type SealedHandlerOptions,
} from ${JSON.stringify(sealedSpecifier)};
import { seal, sealedTypesOf, synthesizeMv, type MvSynthesisOptions, type MvSynthesisResult, type SealableQuery, type SealOptions, type SealTargetOutput } from ${JSON.stringify(sealSpecifier)};
import {
  basin,
  basinCatalogDDL,
  catalogTable,
  deltaLake,
  file,
  iceberg,
  mysql,
  postgres,
  pullIcebergRestCatalog,
  s3,
  s3Expr,
  s3Tables,
  sqlite,
  url,
} from ${JSON.stringify(sourcesSpecifier)};
import {
  parquetToLocal,
  readParquet,
  readParquetMetadata,
  writeParquet,
  type ParquetFileMetadata,
  type ParquetReadOptions,
  type ParquetWriteOptions,
} from ${JSON.stringify(parquetSpecifier)};
import {
  fromArrow,
  fromCsv,
  fromJson,
  fromRows,
  fromTsv,
  toJsonSchema,
  toMarkdown,
  toSerializableRows,
  type FromArrowOptions,
  type JsonSchema,
  type JsonSchemaInput,
  type JsonSchemaObject,
  type JsonSchemaOptions,
  type QueryJsonSchema,
  type SerializableRowsOptions,
  type TableMarkdownOptions,
} from ${JSON.stringify(ioSpecifier)};
import {
  createMcpHandler,
  createMcpServer,
  evaluateVerifiedQueries,
  executeLlmToolCall,
  serveMcpStdio,
  toAiTools,
  toLlmTools,
  type AiTool,
  type EvaluatedVerifiedQuery,
  type LlmToolCall,
  type LlmToolDefinition,
  type McpAuthContext,
  type McpHandlerOptions,
  type McpOAuthOptions,
  type McpServer,
  type McpServerOptions,
  type VerifiedQueryEntry,
} from ${JSON.stringify(mcpSpecifier)};
import {
  defineTable,
  executeDdlStatements,
  mapToLocalEngine,
  planMigration,
  seedCatalog,
  snapshotFromTables,
  snapshotToDdl,
  type DefinedTable,
  type MigrationPlan,
  type SeedCatalogOptions,
  type SeedCatalogResult,
  type SnapshotDdlPlan,
} from ${JSON.stringify(ddlSpecifier)};
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
  type SealedInfiniteQueryOptions,
  type SealedQueryKey,
  type SealedQueryOptions,
  type SealedResource,
} from ${JSON.stringify(reactSpecifier)};
import { sharpe, calmar, bsGreeks, skewness, kurtosis, diff, impliedVol, portfolioReturns, stressGrid, qf, type SharpeOptions, type CalmarOptions, type QfNamespace } from ${JSON.stringify(qfSpecifier)};

type AssertExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never;
type SchemaOfTable<Tbl> = Tbl extends Table<infer S> ? S : never;

const tNow = now();
const err = new ChdfError("E-SERVER", "boom", {
  suggestion: "try again",
  verb: 2,
  expression: "r.x.add(1)",
  server: { code: 62, message: "syntax", queryId: "q-1" },
});
const suggestion: string = err.suggestion;
const verb: number | undefined = err.verb;
const exprText: string | undefined = err.expression;
const srv: { readonly code: number; readonly message: string; readonly queryId: string } | undefined = err.server;
const est = err.estimate;
const path = err.path;
// @ts-expect-error ChdfError does not have a \`fix\` property (#414)
const badFix = err.fix;

const mod: ChdbModuleLike | undefined = undefined;
const sess: ChdbSessionLike | undefined = undefined;
const tOpts: ChdbTransportOptions = { chdbModule: mod, database: "analytics", settings: { max_threads: 2, enable_analyzer: true } };
const cOpts: ConnectLocalOptions = { chdbModule: mod, database: "analytics", settings: { max_threads: 2 } };
const localConnCheck = async (c: LocalConnection): Promise<void> => {
  const f1 = await c.file("trades.parquet");
  const f2 = await c.s3("https://bucket.s3.amazonaws.com/a.parquet", { auth: { kind: "nosign" } });
  const f3 = await c.sqlite("app.db", "users");
  const f4 = await s3Tables(c, { database: "cat", namespace: "ns", table: "t" });
  const f5 = await catalogTable(c, { database: "cat", namespace: "ns", table: "t", columns: { id: t.UInt64 } });
  const f6 = await c.r2({ accountId: "acc", bucket: "b", key: "a.parquet", auth: { kind: "nosign" }, columns: { id: t.UInt64 } });
  const f7 = await c.url("https://example.com/a.parquet", { columns: { id: t.UInt64 } });
  const f8 = await c.postgres({ namedCollection: "pg", table: "orders", columns: { id: t.UInt64 } });
  const f9 = await c.mysql({ namedCollection: "my", table: "events", columns: { id: t.UInt64 } });
  const f10 = await c.iceberg({ namedCollection: "ic", columns: { id: t.UInt64 } });
  const f11 = await c.icebergS3({ url: "https://bucket.s3.amazonaws.com/ice", auth: { kind: "nosign" }, columns: { id: t.UInt64 } });
  const f12 = await c.deltaLake({ namedCollection: "dl", columns: { id: t.UInt64 } });
  const seedOpts: SeedCatalogOptions = { localEngines: true, targetDatabase: "dev_local" };
  const seeded: SeedCatalogResult = await c.seedCatalog(snapshotFromTables([]), seedOpts);
  void [f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, seeded];
};
const offlineSourcesCheck = () => [
  file("trades.parquet", { columns: { id: t.UInt64 } }),
  url("https://example.com/a.parquet"),
  sqlite("app.db", "users"),
  s3("https://bucket.s3.amazonaws.com/a.parquet", { auth: { kind: "nosign" } }),
  s3Expr("https://bucket.s3.amazonaws.com/a.parquet"),
  postgres({ namedCollection: "pg", table: "orders" }),
  mysql({ namedCollection: "my", table: "events" }),
  iceberg({ namedCollection: "ic" }),
  deltaLake({ namedCollection: "dl" }),
];
void [localConnCheck, offlineSourcesCheck];
const srOpts: SerializableRowsOptions = { bigintAsString: "always" };
const mdOpts: TableMarkdownOptions = { maxRows: 20 };
const ioCheck: [typeof toSerializableRows, typeof toMarkdown] = [toSerializableRows, toMarkdown];
const ioParityCheck = (bytes: Uint8Array) => {
  // ADR 0231 / ADR 0241: dist/io.d.ts must preserve inferred row/CSV/TSV/JSON/Arrow schemas (never drift to TAny/DynamicSchema)
  const rowsTbl = fromRows([{ price: 185.5, qty: 10, tags: ["a"] }]);
  type RowsSchema = SchemaOfTable<typeof rowsTbl>;
  const _rowsPrice: AssertExact<RowsSchema["price"], ColType<TFloat, false>> = true;
  const _rowsQty: AssertExact<RowsSchema["qty"], ColType<TFloat, false>> = true;
  const _rowsTags: AssertExact<RowsSchema["tags"], ColType<TArray<TStr, false>, false>> = true;
  // @ts-expect-error fromRows infers closed keys and rejects unknown columns
  rowsTbl.col("typo");

  const jsonTbl = fromJson([{ price: 185.5 }]);
  type JsonSchemaInferred = SchemaOfTable<typeof jsonTbl>;
  const _jsonPrice: AssertExact<JsonSchemaInferred["price"], ColType<TFloat, false>> = true;
  // @ts-expect-error fromJson infers closed keys from row arrays and rejects unknown columns
  jsonTbl.col("typo");

  const csvTbl = fromCsv("type,sales\\ndetached,250");
  type CsvKeys = keyof SchemaOfTable<typeof csvTbl>;
  const _csvKeys: AssertExact<CsvKeys, "type" | "sales"> = true;
  const _csvType = csvTbl.col("type");
  const _csvSales = csvTbl.col("sales");
  // @ts-expect-error fromCsv infers header keys and rejects unknown columns
  csvTbl.col("typo");

  const tsvTbl = fromTsv("type\\tsales\\ndetached\\t250");
  type TsvKeys = keyof SchemaOfTable<typeof tsvTbl>;
  const _tsvKeys: AssertExact<TsvKeys, "type" | "sales"> = true;
  // @ts-expect-error fromTsv infers header keys and rejects unknown columns
  tsvTbl.col("typo");

  const arrowOpts: FromArrowOptions<{ readonly id: typeof t.Int64 }> = { columns: { id: t.Int64 } };
  const arrowTbl = fromArrow(bytes, { columns: { id: t.Int64 } });
  type ArrowSchema = SchemaOfTable<typeof arrowTbl>;
  const _arrowId: AssertExact<ArrowSchema["id"], ColType<TInt<64, true>, false>> = true;
  const _arrowVal: bigint = arrowTbl.col("id").get(0);
  // @ts-expect-error fromArrow({ columns }) rejects unknown columns
  arrowTbl.col("typo");

  return [_rowsPrice, _rowsQty, _rowsTags, _jsonPrice, _csvKeys, _csvType, _csvSales, _tsvKeys, arrowOpts, _arrowId, _arrowVal];
};
void srOpts;
void mdOpts;
void ioCheck;
void ioParityCheck;
const authResCheck: SealedAuthorizeResult | undefined = undefined;
void authResCheck;
const eps: readonly EndpointSpecInput[] = [];
const corsCfg: CorsOptions = { origin: "https://app.example.com", credentials: true };
const hOpts: SealedHandlerOptions = {
  url: "https://ch.example.invalid",
  waitEndOfQuery: false,
  arrow: true,
  timeout: "15s",
  headerTimeout: "5s",
  idleTimeout: "10s",
  cors: corsCfg,
  cacheableGet: "buffer",
  publicKey: "deadbeef".repeat(8),
};
const handler: (req: Request) => Promise<Response> = createSealedHandler(eps, hOpts);
const sigCheck: (m: unknown) => { readonly migrated: ReturnType<typeof migrateManifest>; readonly sig: ManifestSignature; readonly ok: boolean } = (m) => {
  const migrated = migrateManifest(m);
  const sig = signManifest(migrated, { key: "k", keyId: "prod" });
  const ok = verifyManifestSignature(migrated, sig, { key: "k", keyId: "prod" });
  verifyManifest(migrated, { signature: sig, verifyKey: "k", keyId: "prod" });
  const client: SealedClient = createSealedClient(migrated, {
    url: "https://gw.example.invalid",
    method: "auto",
    timeout: "10s",
    headerTimeout: "3s",
    idleTimeout: "5s",
  });
  void [client.one, client.maybeOne, client.scalar, client.stream, eps as readonly EndpointSpec[]];
  return { migrated, sig, ok };
};
const mvCheck: () => MvSynthesisResult = () => {
  const f = tableRef("d", "t", { k: t.String, x: t.Float64 }).groupBy("k").agg((r) => ({ n: count(), s: r.x.sum() }));
  const opts: MvSynthesisOptions = { database: "rollups", orderBy: ["k"] };
  const mv = synthesizeMv(f, opts);
  const sealedMv = seal({ q: f }, { targets: ["endpoints", "mv"], mvDatabase: "rollups", signKey: "secret" });
  const mvOut: SealTargetOutput | undefined = sealedMv.outputs?.mv;
  const parsedEps: readonly EndpointSpec[] | undefined = sealedMv.endpoints;
  const typesStr: string = sealedTypesOf(sealedMv.manifest, "SealedQueries");
  void [sealedMv.artifacts, mvOut, parsedEps, typesStr];
  return mv;
};
const qfCheck = () => {
  const s = sharpe({ returns: 1 as never });
  const c = calmar({ returns: 1 as never, drawdown: 1 as never, method: "cagr" });
  const ns: QfNamespace = qf;
  const opts: SharpeOptions & CalmarOptions = { returns: 1 as never, drawdown: 1 as never, riskFree: 0, method: "cagr" };
  return [s, c, ns, opts, bsGreeks, skewness, kurtosis, diff, impliedVol, portfolioReturns, stressGrid];
};
const jsonSchemaCheck = (): readonly [QueryJsonSchema, JsonSchemaObject, JsonSchema, JsonSchemaInput, JsonSchemaOptions] => {
  const f = tableRef("d", "t", { k: t.String, x: t.Float64 }).select("k", "x");
  const compiled: JsonSchemaInput = f.sql();
  const sOpts: JsonSchemaOptions = { draft: "2020-12", bigintAsString: "unsafe", additionalProperties: false };
  const qSchema: QueryJsonSchema = toJsonSchema(compiled, sOpts);
  const obj: JsonSchemaObject = qSchema.parameters;
  const node: JsonSchema = qSchema.row;
  return [qSchema, obj, node, compiled, sOpts];
};
const mcpCheck = () => {
  const vqr: readonly VerifiedQueryEntry[] = [{ id: "q1", question: "total rows", tags: ["ops"] }];
  const evalOut: readonly EvaluatedVerifiedQuery[] = evaluateVerifiedQueries(vqr);
  const mOpts: McpServerOptions = { maxRows: 50, maxScanRows: 10000, requireCausal: true, allowSafePlans: false, verifiedQueries: vqr };
  const srv2: McpServer = createMcpServer(mOpts);
  const oauth: McpOAuthOptions = { authorizationServers: ["https://auth.example.com"] };
  const hOpts2: McpHandlerOptions = {
    ...mOpts,
    path: "/mcp",
    cors: true,
    oauth,
    authorize: (): McpAuthContext => ({ tenantId: "t1" }),
  };
  const httpHandler: (req: Request) => Promise<Response> = createMcpHandler(hOpts2);
  const tools: readonly LlmToolDefinition[] = toLlmTools(mOpts, { provider: "openai" });
  const aiTools: Readonly<Record<string, AiTool>> = toAiTools(mOpts, { softScanRows: 1000 });
  const call: LlmToolCall = { name: "list_tables", arguments: {} };
  return [srv2, httpHandler, serveMcpStdio, executeLlmToolCall, tools, aiTools, evalOut, call];
};
const ddlCheck = () => {
  const tbl: DefinedTable<{ ts: ReturnType<typeof t.DateTime64>; sym: typeof t.String }> = defineTable({
    database: "m",
    name: "e",
    columns: { ts: t.DateTime64(3), sym: t.String },
    engine: "MergeTree",
    orderBy: ["sym", "ts"],
  });
  const snap = snapshotFromTables([tbl]);
  const ddlPlan: SnapshotDdlPlan = snapshotToDdl(snap);
  const migPlan: MigrationPlan = planMigration(snap, [tbl]);
  const seedFn: (conn: unknown, s: typeof snap) => Promise<SeedCatalogResult> = seedCatalog;
  return [tbl, snap, ddlPlan, migPlan, mapToLocalEngine("SharedMergeTree"), executeDdlStatements, seedFn];
};
const reactCheck = () => {
  const k: SealedQueryKey = sealedQueryKey("q", { n: 1n });
  const runner = { run: async () => { throw new Error("unused"); } };
  const qo: SealedQueryOptions = sealedQueryOptions(runner, "q", { a: "x" }, { staleTime: 1000 });
  const iqo: SealedInfiniteQueryOptions = sealedInfiniteQueryOptions(runner, "q", {
    cursorKeys: ["id"],
    mapCursorParams: () => undefined,
  });
  const res: SealedResource = createSealedResource(runner, "q");
  return [k, qo, iqo, res];
};
const varianceCheck = (
  typedCat: Catalog<
    { readonly shop: { readonly orders: { readonly id: ColType<TInt<32, false>, false>; readonly sym: ColType<TStr, false>; readonly amt: ColType<TFloat, false> } } },
    { readonly shop: { readonly orders: { readonly entityKeys: "sym"; readonly measures: "rev"; readonly measureTypes: { readonly rev: ColType<TFloat, false> } } } }
  >,
  typedConn: Connection<
    { readonly shop: { readonly orders: { readonly id: ColType<TInt<32, false>, false>; readonly sym: ColType<TStr, false>; readonly amt: ColType<TFloat, false> } } },
    { readonly shop: { readonly orders: { readonly entityKeys: "sym"; readonly measures: "rev"; readonly measureTypes: { readonly rev: ColType<TFloat, false> } } } }
  >,
) => {
  const anyConn: AnyConnection = typedConn;
  const mcpFromCat: McpServerOptions = { catalog: typedCat, maxRows: 25 };
  const mcpFromConn: McpServerOptions = { conn: typedConn, maxRows: 25 };
  const sealOpts: SealOptions = { target: "endpoints", catalog: typedCat };
  const mvOpts: MvSynthesisOptions = { catalog: typedCat, orderBy: ["sym"] };
  const sealFactory: SealableQuery = (c: typeof typedCat) => c.db.shop.orders;
  const ov = semanticOverlay(typedCat, { shop: { orders: { measures: { total: (r) => r.amt.sum() } } } });
  const srcPromise = s3(typedConn, "https://bucket.s3.amazonaws.com/a.parquet", { auth: { kind: "nosign" } });
  return [anyConn, createMcpServer(mcpFromCat), createMcpServer(mcpFromConn), sealOpts, mvOpts, sealFactory, ov, srcPromise];
};
const parquetCheck = async (bytes: Uint8Array): Promise<readonly [ParquetFileMetadata, ParquetReadOptions, ParquetWriteOptions]> => {
  const wOpts: ParquetWriteOptions = { codec: "SNAPPY" };
  const rOpts: ParquetReadOptions = { columns: ["id"], rowStart: 0, rowEnd: 10 };
  const outBytes: Uint8Array = writeParquet([{ id: 1, name: "a" }], wOpts);
  const meta = await readParquetMetadata(outBytes);
  const tbl = await readParquet(bytes, rOpts);
  const lf = await parquetToLocal(bytes, rOpts);
  void [tbl, lf, basin, basinCatalogDDL, pullIcebergRestCatalog];
  return [meta, rOpts, wOpts];
};
const ossieContractsCheck = async (): Promise<readonly [OssieDocument, OssieImportResult, OdcsDocument, OdcsImportResult, DataCheckReport]> => {
  const ov = semanticOverlay({ d: { t: tableRef("d", "t", { id: t.UInt64, ts: t.DateTime("UTC"), x: t.Float64 }) } }, {
    d: { t: { measures: { total: (r) => r.x.sum() } } },
  });
  const oDoc = toOssie(ov, { name: "m" }) as OssieDocument;
  const oRes = fromOssie(oDoc);
  const cDoc = toOdcs({ database: "d", table: "t", columns: { id: t.UInt64, x: t.Float64 }, primaryKey: ["id"] });
  const cRes = fromOdcs(cDoc);
  const chks: readonly DataCheck[] = [{ kind: "nullRate", column: "x", maxRate: 0.1 }];
  const compiled = compileDataChecks("d.t", chks);
  void compiled;
  const rep = await runDataChecks("d.t", chks, { connection: { query: async () => ({ data: [] }) } });
  return [oDoc, oRes, cDoc, cRes, rep];
};
const audienceCheck = (): readonly [AudienceView, string, DefineChdfExploreResult] => {
  const spec: AudienceViewSpec = { title: "Check", sections: [{ body: "Metric {{metric:q.x}}" }] };
  const view = defineAudienceView(spec);
  const opts: RenderAudienceOptions = { strict: true };
  const html = renderAudienceHtml(view, { q: [{ x: 1 }] }, opts);
  const elRes = defineChdfExploreElement("chdf-explore");
  return [view, html, elRes];
};
const lakeCheck = async (): Promise<readonly [typeof openIcebergTable, typeof adaptiveExecute, IcebergLocalFrame | undefined, IcebergScanStats | undefined, AdaptiveExecuteResult | undefined]> => {
  return [openIcebergTable, adaptiveExecute, undefined, undefined, undefined];
};
const receiptCheck = async (): Promise<readonly [string, string, AnalyticalReceipt<{ ok: true }>, ReceiptVerificationResult, ReceiptChainVerificationResult, ReceiptLedger]> => {
  const j = canonicalJson({ b: 2, a: 1 });
  const h = hashPayload({ ok: true });
  const r = createReceipt({ payload: { ok: true as const }, issuedAt: "2027-01-01T00:00:00.000Z", prevHash: GENESIS_RECEIPT_HASH, key: "k", decision: "ALLOW" });
  const rAsync = await createReceiptAsync({ payload: { ok: true as const }, issuedAt: "2027-01-01T00:00:00.000Z", key: "k" });
  const v = verifyReceipt(r, { key: "k" });
  const vAsync = await verifyReceiptAsync(rAsync, { key: "k" });
  const vc = verifyReceiptChain([r], { key: "k" });
  const vcAsync = await verifyReceiptChainAsync([rAsync], { key: "k" });
  const ledger = createReceiptLedger({ key: "k" });
  void [h, vAsync, vcAsync];
  return [j, h, r, v, vc, ledger];
};
const mosaicCheck = () => {
  const conn = createHybridPreaggConnector([{ sym: "SPY", px: 500 }], { dimensions: ["sym"], measures: { px: "additive" } });
  const sp = requestToSearchParams({ from: "events", by: ["sym"], limit: 5 });
  const req = searchParamsToRequest(sp);
  const exp = createExploreHandler([{ sym: "SPY", px: 500 }], { title: "Check" });
  return [conn, sp, req, exp];
};
const geoCheck = () => {
  const pt: GeoJsonGeometry = { type: "Point", coordinates: [-122.4194, 37.7749] };
  const wkb = toWkb(pt, { srid: 4326 });
  const backWkb = parseWkb(wkb);
  const backWkt = parseWkt(toWkt(pt));
  const tile = lonLatToTile(-122.4194, 37.7749, 10);
  const bbox = slippyTileBbox(tile.z, tile.x, tile.y);
  const filt = geoBboxFilter(bbox);
  return [backWkb, backWkt, tile, bbox, filt, guardCoords, safeToH3];
};
void [tNow, suggestion, verb, exprText, srv, est, path, badFix, sess, tOpts, cOpts, handler, sigCheck, mvCheck, qfCheck, jsonSchemaCheck, mcpCheck, ddlCheck, reactCheck, varianceCheck, parquetCheck, ossieContractsCheck, audienceCheck, lakeCheck, receiptCheck, mosaicCheck, geoCheck];
`,
      "utf8",
    );
    writeFileSync(
      join(tmpDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["es2022", "dom"],
          skipLibCheck: false,
        },
        files: ["check.ts"],
      }),
      "utf8",
    );
    const ts5Bin = resolve(ROOT, "node_modules/ts-floor/bin/tsc");
    const ts7Bin = resolve(ROOT, "node_modules/typescript/bin/tsc");
    for (const [label, tscBin] of [
      ["TS 5.0 (floor)", ts5Bin],
      ["TS 7.0 (current)", ts7Bin],
    ] as const) {
      try {
        execFileSync(process.execPath, [tscBin, "-p", join(tmpDir, "tsconfig.json"), "--pretty", "false"], {
          cwd: tmpDir,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string };
        throw new Error(`dist declaration verify failed on ${label}:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      }
    }

    // Verify CommonJS consumer declaration resolution across TS 7.0 (`module: "NodeNext"` and `module: "CommonJS"`)
    // and TS 5.0 floor (`module: "NodeNext"` and `module: "CommonJS"` with `moduleResolution: "NodeNext"` via `await import()`).
    const cjsDir = join(tmpDir, "cjs-consumer");
    const cjsPkgDir = join(cjsDir, "node_modules", "@chdf", "chdf");
    mkdirSync(cjsPkgDir, { recursive: true });
    copyFileSync(resolve(ROOT, "package.json"), join(cjsPkgDir, "package.json"));
    cpSync(DIST, join(cjsPkgDir, "dist"), { recursive: true });
    writeFileSync(join(cjsDir, "package.json"), JSON.stringify({ name: "verify-cjs", type: "commonjs" }), "utf8");

    writeFileSync(
      join(cjsDir, "cjs-static.ts"),
      `import { tableRef, t, count, type CompiledQuery } from "@chdf/chdf";
import { createSealedClient, createSealedHandler, type SealedClient } from "@chdf/chdf/sealed";
import { seal, type SealOutput } from "@chdf/chdf/seal";
import { encodeArrowStream } from "@chdf/chdf/arrow";
import { fromCsv, toJson } from "@chdf/chdf/io";
import { help } from "@chdf/chdf/guide";
import "@chdf/chdf/guide/packs";
import { sharpe } from "@chdf/chdf/packs/qf";
import { fileExpr } from "@chdf/chdf/sources";
import { writeParquet } from "@chdf/chdf/parquet";
import { createExploreHandler, createHybridPreaggConnector, requestToSearchParams, searchParamsToRequest } from "@chdf/chdf/mosaic";
import { fromOssie, toOssie } from "@chdf/chdf/ossie";
import { compileDataChecks, fromOdcs, toOdcs } from "@chdf/chdf/contracts";
import { defineAudienceView, defineChdfExploreElement, renderAudienceHtml } from "@chdf/chdf/audience";
import { adaptiveExecute, openIcebergTable } from "@chdf/chdf/lake";
import { createReceipt, verifyReceiptChain } from "@chdf/chdf/receipt";
import { lonLatToTile, parseWkb, parseWkt, toWkb, toWkt } from "@chdf/chdf/geo";
import type { ChdbModuleLike } from "@chdf/chdf/chdb";

const f = tableRef("d", "t", { k: t.String, x: t.Float64 }).groupBy("k").agg((r) => ({ n: count(), s: r.x.sum() }));
const compiled: CompiledQuery = f.sql();
const out: SealOutput = seal({ q: f }, { target: "endpoints" });
const client: SealedClient = createSealedClient(out.manifest, { url: "https://example.invalid" });
const handler = createSealedHandler(out.serverArtifact, { url: "https://example.invalid" });
const tbl = fromCsv("k,x\\na,1\\n");
const json = toJson(tbl);
const ipc = encodeArrowStream(tbl);
const pq = writeParquet(tbl);
const doc = help("wavg");
const expr = fileExpr("a.parquet");
const mod: ChdbModuleLike | undefined = undefined;
void [compiled, client, handler, json, ipc, pq, doc, sharpe, expr, mod, createHybridPreaggConnector, requestToSearchParams, searchParamsToRequest, createExploreHandler, fromOssie, toOssie, fromOdcs, toOdcs, compileDataChecks, defineAudienceView, renderAudienceHtml, defineChdfExploreElement, openIcebergTable, adaptiveExecute, createReceipt, verifyReceiptChain, toWkb, parseWkb, toWkt, parseWkt, lonLatToTile];
`,
      "utf8",
    );

    writeFileSync(
      join(cjsDir, "cjs-req.ts"),
      `import chdf = require("@chdf/chdf");
import sealed = require("@chdf/chdf/sealed");
import sealMod = require("@chdf/chdf/seal");
import io = require("@chdf/chdf/io");
import arrow = require("@chdf/chdf/arrow");
import guide = require("@chdf/chdf/guide");
import qfMod = require("@chdf/chdf/packs/qf");
import sources = require("@chdf/chdf/sources");
import parquet = require("@chdf/chdf/parquet");
import mosaic = require("@chdf/chdf/mosaic");
import ossie = require("@chdf/chdf/ossie");
import contracts = require("@chdf/chdf/contracts");
import audience = require("@chdf/chdf/audience");
import lake = require("@chdf/chdf/lake");
import receipt = require("@chdf/chdf/receipt");
import geo = require("@chdf/chdf/geo");
import chdb = require("@chdf/chdf/chdb");

const f = chdf.tableRef("d", "t", { k: chdf.t.String });
const q: chdf.CompiledQuery = f.sql();
const tbl = io.fromCsv("k\\na\\n");
const ipc = arrow.encodeArrowStream(tbl);
const pq = parquet.writeParquet(tbl);
const out = sealMod.seal({ q: f }, { target: "endpoints" });
const client: sealed.SealedClient = sealed.createSealedClient(out.manifest, { url: "https://example.invalid" });
void [q, ipc, pq, client, guide.help, qfMod.sharpe, sources.fileExpr, chdb.createChdbTransport, mosaic.createHybridPreaggConnector, ossie.fromOssie, contracts.fromOdcs, audience.defineAudienceView, lake.openIcebergTable, receipt.createReceipt, geo.toWkb];
`,
      "utf8",
    );

    writeFileSync(
      join(cjsDir, "cjs-dyn.ts"),
      `export async function verifyCjsDyn() {
  const chdf = await import("@chdf/chdf");
  const sealed = await import("@chdf/chdf/sealed");
  const sealMod = await import("@chdf/chdf/seal");
  const io = await import("@chdf/chdf/io");
  const arrow = await import("@chdf/chdf/arrow");
  const guide = await import("@chdf/chdf/guide");
  await import("@chdf/chdf/guide/packs");
  const qfMod = await import("@chdf/chdf/packs/qf");
  const sources = await import("@chdf/chdf/sources");
  const parquet = await import("@chdf/chdf/parquet");
  const mosaic = await import("@chdf/chdf/mosaic");
  const ossie = await import("@chdf/chdf/ossie");
  const contracts = await import("@chdf/chdf/contracts");
  const audience = await import("@chdf/chdf/audience");
  const lake = await import("@chdf/chdf/lake");
  const receipt = await import("@chdf/chdf/receipt");
  const geo = await import("@chdf/chdf/geo");
  const chdb = await import("@chdf/chdf/chdb");

  const f = chdf.tableRef("d", "t", { k: chdf.t.String });
  const compiled = f.sql();
  const out = sealMod.seal({ q: f }, { target: "endpoints" });
  const client = sealed.createSealedClient(out.manifest, { url: "https://example.invalid" });
  const tbl = io.fromCsv("k\\na\\n");
  const ipc = arrow.encodeArrowStream(tbl);
  const pq = parquet.writeParquet(tbl);
  const tr = chdb.createChdbTransport({} as Parameters<typeof chdb.createChdbTransport>[0]);
  return [compiled, client, ipc, pq, guide.help("wavg"), qfMod.sharpe, sources.fileExpr("a.parquet"), tr, mosaic.createHybridPreaggConnector, ossie.fromOssie, contracts.fromOdcs, audience.defineAudienceView, lake.openIcebergTable, receipt.createReceipt, geo.toWkb];
}
`,
      "utf8",
    );

    const cjsChecks: readonly {
      readonly label: string;
      readonly tscBin: string;
      readonly compilerOptions: Record<string, unknown>;
      readonly files: readonly string[];
    }[] = [
      {
        label: "TS 7.0 CJS (module: NodeNext)",
        tscBin: ts7Bin,
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
        files: ["cjs-static.ts", "cjs-req.ts", "cjs-dyn.ts"],
      },
      {
        label: "TS 7.0 CJS (module: CommonJS)",
        tscBin: ts7Bin,
        compilerOptions: { module: "commonjs" },
        files: ["cjs-static.ts", "cjs-req.ts", "cjs-dyn.ts"],
      },
      {
        label: "TS 5.0 CJS (module: NodeNext, dynamic import)",
        tscBin: ts5Bin,
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
        files: ["cjs-dyn.ts"],
      },
      {
        label: "TS 5.0 CJS (module: CommonJS, moduleResolution: NodeNext, dynamic import)",
        tscBin: ts5Bin,
        compilerOptions: { module: "commonjs", moduleResolution: "nodenext" },
        files: ["cjs-dyn.ts"],
      },
    ];

    for (const check of cjsChecks) {
      writeFileSync(
        join(cjsDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            noEmit: true,
            strict: true,
            target: "es2022",
            lib: ["es2022", "dom"],
            skipLibCheck: false,
            ...check.compilerOptions,
          },
          files: check.files,
        }),
        "utf8",
      );
      try {
        execFileSync(process.execPath, [check.tscBin, "-p", join(cjsDir, "tsconfig.json"), "--pretty", "false"], {
          cwd: cjsDir,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string };
        throw new Error(`dist CommonJS declaration verify failed on ${check.label}:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Neutral edge/browser runtime smoke test (no Node globals: process, Buffer, global removed).
  const { ByteWriter: EdgeByteWriter } = await import("hyparquet-writer/src/index.js");
  const { writeDataManifest: writeEdgeDataManifest } = await import("icebird/src/write/manifest.js");
  const { writeManifestList: writeEdgeManifestList } = await import("icebird/src/write/manifest-list.js");
  const reencodeEdgeAvroDeflate = (raw: Uint8Array): Uint8Array => {
    let pos = 4;
    const readZZ = (): number => {
      let r = 0;
      let s = 0;
      for (;;) {
        const b = raw[pos++]!;
        r |= (b & 0x7f) << s;
        if ((b & 0x80) === 0) return (r >>> 1) ^ -(r & 1);
        s += 7;
      }
    };
    const writeZZ = (dst: number[], n: number): void => {
      let zz = (n << 1) ^ (n >> 31);
      while ((zz & ~0x7f) !== 0) {
        dst.push((zz & 0x7f) | 0x80);
        zz >>>= 7;
      }
      dst.push(zz & 0x7f);
    };
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const entries: [string, Uint8Array][] = [];
    for (;;) {
      const cnt = readZZ();
      if (cnt === 0) break;
      if (cnt < 0) readZZ();
      for (let i = 0; i < Math.abs(cnt); i++) {
        const kl = readZZ();
        const k = dec.decode(raw.subarray(pos, pos + kl));
        pos += kl;
        const vl = readZZ();
        const v = raw.subarray(pos, pos + vl);
        pos += vl;
        entries.push([k, k === "avro.codec" ? enc.encode("deflate") : v]);
      }
    }
    const sync = raw.subarray(pos, pos + 16);
    pos += 16;
    const out: number[] = [0x4f, 0x62, 0x6a, 0x01];
    writeZZ(out, entries.length);
    for (const [k, v] of entries) {
      const kb = enc.encode(k);
      writeZZ(out, kb.byteLength);
      for (const b of kb) out.push(b);
      writeZZ(out, v.byteLength);
      for (const b of v) out.push(b);
    }
    out.push(0);
    for (const b of sync) out.push(b);
    while (pos < raw.byteLength) {
      const rc = readZZ();
      if (rc === 0) break;
      const bs = readZZ();
      const blk = raw.subarray(pos, pos + bs);
      pos += bs;
      const bSync = raw.subarray(pos, pos + 16);
      pos += 16;
      const comp = deflateRawSync(blk, { level: 6 });
      writeZZ(out, rc);
      writeZZ(out, comp.byteLength);
      for (const b of comp) out.push(b);
      for (const b of bSync) out.push(b);
    }
    return new Uint8Array(out);
  };
  const edgeDeflateSchema = {
    type: "struct" as const,
    "schema-id": 0,
    fields: [{ id: 1, name: "id", required: true, type: "int" as const }],
  };
  const edgeManifestWriter = new EdgeByteWriter();
  await writeEdgeDataManifest({
    writer: edgeManifestWriter,
    schema: edgeDeflateSchema,
    partitionSpec: { "spec-id": 0, fields: [] },
    snapshotId: 9n,
    dataFiles: [],
    formatVersion: 2,
  });
  const edgeManifestBytes = reencodeEdgeAvroDeflate(edgeManifestWriter.getBytes());
  const edgeManifestListWriter = new EdgeByteWriter();
  await writeEdgeManifestList({
    writer: edgeManifestListWriter,
    snapshotId: 9n,
    sequenceNumber: 1n,
    manifests: [
      {
        manifest_path: "https://edge.example.invalid/tbl/metadata/m1.avro",
        manifest_length: BigInt(edgeManifestBytes.byteLength),
        partition_spec_id: 0,
        content: 0,
        sequence_number: 1n,
        min_sequence_number: 1n,
        added_snapshot_id: 9n,
        added_files_count: 0,
        existing_files_count: 0,
        deleted_files_count: 0,
        added_rows_count: 0n,
        existing_rows_count: 0n,
        deleted_rows_count: 0n,
      },
    ],
    formatVersion: 2,
  });
  const edgeManifestListBytes = reencodeEdgeAvroDeflate(edgeManifestListWriter.getBytes());
  const edgeGzPlain = new TextEncoder().encode("neutral-edge-gzip-sync-check-".repeat(8));
  const edgeGzBytes = new Uint8Array(gzipSync(edgeGzPlain));
  const edgeMetaGzBytes = new Uint8Array(
    gzipSync(
      new TextEncoder().encode(
        JSON.stringify({
          "format-version": 2,
          "table-uuid": "00000000-0000-0000-0000-000000000002",
          location: "https://edge.example.invalid/tbl",
          "last-sequence-number": 1,
          "last-updated-ms": 1700000000000,
          "last-column-id": 1,
          "current-schema-id": 0,
          schemas: [edgeDeflateSchema],
          "default-spec-id": 0,
          "partition-specs": [{ "spec-id": 0, fields: [] }],
          "last-partition-id": 999,
          "default-sort-order-id": 0,
          "sort-orders": [{ "order-id": 0, fields: [] }],
          "current-snapshot-id": "9",
          snapshots: [
            {
              "snapshot-id": "9",
              "sequence-number": 1,
              "timestamp-ms": 1700000000000,
              "manifest-list": "https://edge.example.invalid/tbl/metadata/snap-9.avro",
              summary: { operation: "append" },
            },
          ],
        }),
      ),
    ),
  );
  const edgeScript = `
const distBase = ${JSON.stringify(pathToFileURL(DIST).href + "/")};
const origExit = process.exit.bind(process);
const origStderr = process.stderr.write.bind(process.stderr);
delete globalThis.process;
delete globalThis.Buffer;
delete globalThis.global;
// Node's built-in undici Request/Response internally calls Buffer.isBuffer; install minimal
// pure-JS Fetch classes so the entire test executes with process, Buffer, and global deleted.
class EdgeHeaders {
  #m = new Map();
  constructor(init) {
    if (init instanceof EdgeHeaders) {
      for (const [k, v] of init.entries()) this.set(k, v);
    } else if (init && typeof init === "object") {
      for (const [k, v] of Object.entries(init)) this.set(k, String(v));
    }
  }
  get(k) { return this.#m.get(String(k).toLowerCase()) ?? null; }
  set(k, v) { this.#m.set(String(k).toLowerCase(), String(v)); }
  has(k) { return this.#m.has(String(k).toLowerCase()); }
  entries() { return this.#m.entries(); }
  [Symbol.iterator]() { return this.#m.entries(); }
}
class EdgeRequest {
  constructor(url, init = {}) {
    this.url = String(url);
    this.method = String(init.method ?? "GET").toUpperCase();
    this.headers = new EdgeHeaders(init.headers);
    this._body = init.body ?? null;
  }
  async text() { return typeof this._body === "string" ? this._body : ""; }
  async json() { return JSON.parse(await this.text()); }
}
class EdgeResponse {
  constructor(body = null, init = {}) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new EdgeHeaders(init.headers);
    this._bytes = body instanceof Uint8Array ? body : typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(0);
    this.body = null;
  }
  async arrayBuffer() { return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength); }
  async text() { return new TextDecoder().decode(this._bytes); }
  async json() { return JSON.parse(await this.text()); }
}
globalThis.Headers = EdgeHeaders;
globalThis.Request = EdgeRequest;
globalThis.Response = EdgeResponse;
try {
  if (typeof globalThis.process !== "undefined" || typeof globalThis.Buffer !== "undefined" || typeof globalThis.global !== "undefined") {
    throw new Error("Failed to strip Node globals for neutral runtime test");
  }
  const chdf = await import(distBase + "index.js");
  const sealMod = await import(distBase + "seal.js");
  const sealed = await import(distBase + "sealed.js");
  const arrow = await import(distBase + "arrow.js");
  const io = await import(distBase + "io.js");
  const parquet = await import(distBase + "parquet.js");
  const mosaic = await import(distBase + "mosaic.js");
  const ossie = await import(distBase + "ossie.js");
  const contracts = await import(distBase + "contracts-odcs.js");
  const audience = await import(distBase + "audience.js");
  const receipt = await import(distBase + "receipt.js");
  const geo = await import(distBase + "geo.js");

  const geoPt = { type: "Point", coordinates: [-122.4194, 37.7749] };
  const geoEwkb = geo.toWkb(geoPt, { srid: 4326 });
  const geoDec = geo.parseWkb(geoEwkb);
  if (geoDec.srid !== 4326 || geoDec.geometry.type !== "Point") {
    throw new Error("geo.js EWKB round-trip failed in edge smoke test");
  }
  if (geo.parseWkt(geo.toWkt(geoPt)).type !== "Point") {
    throw new Error("geo.js WKT round-trip failed in edge smoke test");
  }
  const geoTile = geo.lonLatToTile(-122.4194, 37.7749, 10);
  const geoBbox = geo.slippyTileBbox(geoTile.z, geoTile.x, geoTile.y);
  if (geoTile.z !== 10 || geoBbox.length !== 4 || !geo.geoBboxFilter(geoBbox)) {
    throw new Error("geo.js tile/bbox helpers failed in edge smoke test");
  }

  const r1 = receipt.createReceipt({ payload: { b: 2, a: 1 }, issuedAt: "2027-01-01T00:00:00.000Z", decision: "ALLOW", key: "edge-secret" });
  const r2 = receipt.createReceipt({ payload: { ok: false }, issuedAt: "2027-01-01T00:01:00.000Z", prevHash: r1.receiptHash, decision: "REFUSE", key: "edge-secret" });
  const rCheck = receipt.verifyReceiptChain([r1, r2], { key: "edge-secret", requireSignature: true });
  if (!rCheck.ok || rCheck.count !== 2 || rCheck.headHash !== r2.receiptHash) {
    throw new Error("receipt.js chain verification failed in edge smoke test");
  }

  const audView = audience.defineAudienceView({
    title: "Edge Report",
    sections: [{ heading: "KPI", body: "Total {{metric:edge_q.px | format=currency:USD}}\\n\\n{{table:edge_q}}\\n\\n{{chart:edge_q | y=px}}" }],
  });
  const audHtml = audience.renderAudienceHtml(audView, { edge_q: [{ sym: "SPY", px: 500 }] });
  if (!audHtml.includes("chdf-provenance") || !audHtml.includes("Content-Security-Policy") || !audHtml.includes("$500.00")) {
    throw new Error("renderAudienceHtml mismatch in edge smoke test");
  }
  const audEl = audience.defineChdfExploreElement();
  if (audEl.defined !== false || audEl.reason !== "customElements-unavailable") {
    throw new Error("defineChdfExploreElement should gracefully no-op in edge runtime without customElements");
  }
  const lake = await import(distBase + "lake.js");

  if (typeof lake.openIcebergTable !== "function" || typeof lake.adaptiveExecute !== "function") {
    throw new Error("lake.js missing openIcebergTable/adaptiveExecute exports in edge smoke test");
  }
  const emptyMeta = {
    "format-version": 2,
    "table-uuid": "00000000-0000-0000-0000-000000000001",
    location: "https://edge.example.invalid/tbl",
    "last-sequence-number": 0,
    "last-updated-ms": 1700000000000,
    "last-column-id": 1,
    "current-schema-id": 0,
    schemas: [{ type: "struct", "schema-id": 0, fields: [{ id: 1, name: "id", required: true, type: "int" }] }],
    "default-spec-id": 0,
    "partition-specs": [{ "spec-id": 0, fields: [] }],
    "last-partition-id": 999,
    "default-sort-order-id": 0,
    "sort-orders": [{ "order-id": 0, fields: [] }],
  };
  const edgeLake = await lake.openIcebergTable("https://edge.example.invalid/tbl/metadata/v1.metadata.json", {
    fetch: async () => new Response(JSON.stringify(emptyMeta), { status: 200, headers: { "content-type": "application/json" } }),
  });
  if (edgeLake.rowCount !== 0 || edgeLake.formatVersion !== 2 || edgeLake.then !== undefined) {
    throw new Error("openIcebergTable empty v2 table mismatch in edge smoke test");
  }
  const edgeFiles = new Map([
    ["https://edge.example.invalid/tbl/metadata/v2.metadata.json.gz", new Uint8Array(${JSON.stringify([...edgeMetaGzBytes])})],
    ["https://edge.example.invalid/tbl/metadata/snap-9.avro", new Uint8Array(${JSON.stringify([...edgeManifestListBytes])})],
    ["https://edge.example.invalid/tbl/metadata/m1.avro", new Uint8Array(${JSON.stringify([...edgeManifestBytes])})],
  ]);
  const prevEdgeDS = globalThis.DecompressionStream;
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true, writable: true });
  try {
    const edgeDeflateLake = await lake.openIcebergTable("https://edge.example.invalid/tbl/metadata/v2.metadata.json.gz", {
      fetch: async (url, init) => {
        const bytes = edgeFiles.get(String(url));
        if (!bytes) return new Response("Not Found", { status: 404 });
        const range = init?.headers ? new Headers(init.headers).get("range") : null;
        if (range) {
          const m = /^bytes=(\\d+)-(\\d*)$/.exec(range.trim());
          if (m) {
            const lo = Number(m[1]);
            const hi = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
            const slice = bytes.slice(lo, hi + 1);
            return new Response(slice, {
              status: 206,
              headers: { "content-range": "bytes " + lo + "-" + hi + "/" + bytes.byteLength, "content-length": String(slice.byteLength) },
            });
          }
        }
        return new Response(bytes.slice(), { status: 200, headers: { "content-length": String(bytes.byteLength) } });
      },
    });
    if (edgeDeflateLake.totalManifests !== 1 || edgeDeflateLake.rowCount !== 0 || edgeDeflateLake.formatVersion !== 2) {
      throw new Error("openIcebergTable deflate Avro manifest decode mismatch in edge smoke test");
    }
    const edgeGzPlainBytes = new Uint8Array(${JSON.stringify([...edgeGzPlain])});
    const edgeGzIn = new Uint8Array(${JSON.stringify([...edgeGzBytes])});
    const edgeGzOut = parquet.PARQUET_COMPRESSORS.GZIP(edgeGzIn, edgeGzPlainBytes.byteLength);
    if (edgeGzOut.byteLength !== edgeGzPlainBytes.byteLength || edgeGzOut.some((b, i) => b !== edgeGzPlainBytes[i])) {
      throw new Error("PARQUET_COMPRESSORS.GZIP sync decode mismatch in edge smoke test");
    }
    const edgeGzAsyncOut = await parquet.decompressGzipAsync(edgeGzIn);
    if (edgeGzAsyncOut.byteLength !== edgeGzPlainBytes.byteLength || edgeGzAsyncOut.some((b, i) => b !== edgeGzPlainBytes[i])) {
      throw new Error("decompressGzipAsync fallback mismatch in edge smoke test");
    }
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", { value: prevEdgeDS, configurable: true, writable: true });
  }

  const ossieDoc = ossie.toOssie([{ database: "edge", table: "events", roles: { eventTime: "ts" } }], { name: "edge" });
  const ossieBack = ossie.fromOssie(ossieDoc);
  if (ossieBack.datasets[0].table !== "events") throw new Error("Ossie round-trip mismatch in edge smoke test");

  const odcsDoc = contracts.toOdcs({ database: "edge", table: "events", columns: { id: chdf.t.UInt64, px: chdf.t.Float64 }, primaryKey: ["id"] });
  const odcsBack = contracts.fromOdcs(odcsDoc);
  if (odcsBack.apiVersion !== "v3.2.0" || odcsBack.tables[0].table !== "events") throw new Error("ODCS round-trip mismatch in edge smoke test");
  const dc = contracts.compileDataChecks("edge.events", [{ kind: "regex", column: "id", pattern: "^[0-9]+$" }]);
  if (!dc.sql.includes("match(") || dc.params.length !== 1) throw new Error("compileDataChecks mismatch in edge smoke test");

  const frame = chdf.tableRef("edge", "events", { id: chdf.t.UInt64, px: chdf.t.Float64 })
    .final()
    .assign((r) => ({ tag: chdf.lit(null, chdf.t.String), doubled: r.px.mul(2) }));
  const compiled = frame.sql();
  if (!compiled.sql.includes("FINAL") || !compiled.sql.includes("CAST(NULL AS Nullable(String))")) {
    throw new Error("Unexpected SQL in edge smoke test: " + compiled.sql);
  }
  const srcText = chdf.toSource(frame.toIR());
  const back = chdf.parseSource(srcText, { mode: "safe" });
  if (chdf.planHash(back) !== chdf.planHash(frame.toIR())) {
    throw new Error("Source round-trip hash mismatch in edge smoke test");
  }

  const csvTable = io.fromCsv("sym,px\\nSPY,500\\nQQQ,400\\n");
  const localOut = chdf.toLocal(csvTable).filter((r) => r.px.gt(450)).collect();
  if (localOut.numRows !== 1) throw new Error("Expected 1 filtered row in edge toLocal()");
  if (Object.getPrototypeOf([...localOut.rows()][0]) !== Object.prototype) {
    throw new Error("Expected Table.rows() to yield plain Object.prototype rows in edge smoke test");
  }
  if (localOut.toJson() !== '[{"sym":"SPY","px":500}]' || localOut.toCsv() !== "sym,px\\nSPY,500" || localOut.toNdjson() !== '{"sym":"SPY","px":500}') {
    throw new Error("Unexpected Table serialization output in edge smoke test");
  }
  if (JSON.stringify(localOut.toSerializableRows()) !== '[{"sym":"SPY","px":500}]') {
    throw new Error("Unexpected Table.toSerializableRows() output in edge smoke test");
  }

  const arrowBytes = arrow.encodeArrowStream(localOut);
  const decoded = arrow.decodeArrowStream(arrowBytes, localOut.meta);
  if (decoded.numRows !== 1) throw new Error("Arrow round-trip mismatch in edge smoke test");

  const pqBytes = parquet.writeParquet(localOut, { codec: "SNAPPY" });
  const pqMeta = await parquet.readParquetMetadata(pqBytes);
  if (pqMeta.numRows !== 1 || pqMeta.columns.length !== 2) throw new Error("Parquet metadata mismatch in edge smoke test");
  const pqTable = await parquet.readParquet(pqBytes);
  if (pqTable.numRows !== 1 || [...pqTable.rows()][0].sym !== "SPY") throw new Error("Parquet round-trip mismatch in edge smoke test");
  const pqLocal = (await parquet.parquetToLocal(pqBytes)).collect();
  if (pqLocal.numRows !== 1) throw new Error("parquetToLocal mismatch in edge smoke test");

  const mvFrame = chdf.tableRef("edge", "metrics", { sym: chdf.t.String, px: chdf.t.Float64, qty: chdf.t.UInt32 })
    .groupBy("sym")
    .agg((r) => ({ n: chdf.count(), total: r.px.sum(), units: r.qty.sum() }));
  const mv = sealMod.synthesizeMv(mvFrame);
  if (!mv.tableDdl.includes("AggregatingMergeTree()") || !mv.viewDdl.includes("CREATE MATERIALIZED VIEW") || !mv.rollupReadSql.includes("sumMerge")) {
    throw new Error("Unexpected synthesizeMv() output in edge smoke test");
  }
  const incPlan = sealMod.planIncrementalization(mvFrame);
  if (incPlan.route !== "clickhouse-incremental-mv" || !incPlan.clickhouseMvSql) {
    throw new Error("Unexpected planIncrementalization() output in edge smoke test");
  }
  const felderaProg = sealMod.emitFelderaSql(mvFrame, { viewName: "edge_mv_v" });
  if (felderaProg.dialect !== "feldera-calcite-ansi" || !felderaProg.viewDdl.includes('CREATE MATERIALIZED VIEW "edge_mv_v"')) {
    throw new Error("Unexpected emitFelderaSql() output in edge smoke test");
  }
  const mvSealed = sealMod.seal({ by_sym: mvFrame }, { target: "mv", mvDatabase: "edge_mv" });
  if (!mvSealed.artifacts || !mvSealed.artifacts["mv.sql"] || !mvSealed.artifacts["mv-reads.sql"] || !mvSealed.artifacts["mv-catalog.json"]) {
    throw new Error("Missing MV artifacts in edge smoke test");
  }

  const out = sealMod.seal(
    { ping: frame.filter((r) => r.px.ge(chdf.param("minPx", chdf.t.Float64))) },
    { target: "endpoints", signKey: "edge-hmac-secret", signKeyId: "edge-k1" },
  );
  if (out.manifest.sealVersion !== "1.0") throw new Error("Expected sealVersion 1.0 in edge smoke test");
  if (!out.signature || out.signature.alg !== "hmac-sha256" || out.signature.keyId !== "edge-k1") {
    throw new Error("Expected detached HMAC signature from seal() in edge smoke test");
  }
  const verified = sealed.verifyManifest(out.manifest, {
    signature: out.signature,
    verifyKey: "edge-hmac-secret",
    keyId: "edge-k1",
  });
  const legacyRaw = { ...JSON.parse(JSON.stringify(out.manifest)), sealVersion: "0.5" };
  const migrated = sealed.migrateManifest(legacyRaw);
  if (migrated.sealVersion !== "1.0" || migrated.migratedFrom !== "0.5") {
    throw new Error("migrateManifest failed in edge smoke test");
  }
  const manualSig = sealed.signManifest(verified, { key: "edge-hmac-secret", keyId: "edge-k1" });
  if (!sealed.verifyManifestSignature(verified, manualSig, { key: "edge-hmac-secret", keyId: "edge-k1" })) {
    throw new Error("verifyManifestSignature failed in edge smoke test");
  }
  const bound = sealed.bindSealedParams(verified.queries[0], { minPx: 10 });
  if (bound.params.find((p) => p.name === "minPx")?.value !== "10") throw new Error("bindSealedParams failed in edge smoke test");
  const handler = sealed.createSealedHandler(out.serverArtifact, {
    url: "https://ch.example.invalid",
    fetch: async () => new Response(new Uint8Array([0]), { status: 200 }),
  });
  const badRes = await handler(new Request("https://app.example.invalid/unknown", { method: "POST" }));
  if (badRes.status !== 404) throw new Error("Expected 404 from createSealedHandler on unknown route");
  const okRes = await handler(new Request("https://app.example.invalid" + verified.queries[0].route + "?minPx=10", { method: "GET" }));
  if (okRes.status !== 200) throw new Error("Expected 200 from createSealedHandler on valid sealed route, got " + okRes.status);

  const staticOut = sealMod.seal(
    { edge_static: frame.select("id", "px") },
    { target: "static", staticData: { edge_static: [{ id: "1", px: 42 }] }, signKey: "edge-static-secret", signKeyId: "sk1" },
  );
  const staticCli = sealed.createStaticSealedClient(staticOut.staticBundle, { verifyKey: "edge-static-secret", keyId: "sk1" });
  const staticTbl = await staticCli.run("edge_static");
  if (staticTbl.numRows !== 1) throw new Error("Expected 1 row from createStaticSealedClient in edge smoke test");

  const mConn = mosaic.createHybridPreaggConnector([{ sym: "SPY", px: 500, num: 100, den: 2 }], {
    dimensions: ["sym"],
    measures: { px: "additive", rate: { kind: "ratio", numerator: "num", denominator: "den" } },
  });
  const mRows = await mConn.query({ type: "json", groupBy: ["sym"], measures: ["px", "rate"] });
  if (!Array.isArray(mRows) || mRows.length !== 1 || mRows[0].rate !== 50) {
    throw new Error("Mosaic hybrid pre-agg ratio calculation mismatch in edge smoke test");
  }
  const sp = mosaic.requestToSearchParams({ from: "events", by: ["sym"], limit: 10 });
  const reqBack = mosaic.searchParamsToRequest(sp);
  if (reqBack.from !== "events" || reqBack.limit !== 10) throw new Error("URL state round-trip mismatch in edge smoke test");
  const exploreHandler = mosaic.createExploreHandler([{ sym: "SPY", px: 500 }], { title: "Edge Explore" });
  const exploreRes = await exploreHandler(new Request("https://app.example.invalid/"));
  if (exploreRes.status !== 200 || !(await exploreRes.text()).includes("Edge Explore")) {
    throw new Error("createExploreHandler HTML response failed in edge smoke test");
  }
} catch (err) {
  origStderr(String(err?.stack ?? err) + "\\n");
  origExit(1);
}
`;
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", edgeScript], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`Neutral edge/browser runtime smoke test failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
  }

  return { subpathsChecked };
}

if (import.meta.main) {
  const t0 = performance.now();
  const res = await buildDist();
  const ms = Math.round(performance.now() - t0);
  console.log(
    `Built dist/ in ${ms} ms (${res.files.length} shared outputs + declarations; sealed compiler-free: ${res.sealedCompilerFree}, arrow-free: ${res.sealedArrowFree}).`,
  );
  if (process.argv.includes("--verify")) {
    const v0 = performance.now();
    const verified = await verifyDist();
    const vms = Math.round(performance.now() - v0);
    console.log(
      `Verified dist/ in ${vms} ms (${verified.subpathsChecked} subpath exports matched .d.ts 1:1; CLI shared chunks, TS 5.0 & TS 7.0 checks passed).`,
    );
  }
}
