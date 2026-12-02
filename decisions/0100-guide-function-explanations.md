# 0100: Plain-English function explanations and optional lookup API in `chdf/guide`

2026-12-02 · accepted

## Context

`chdf/guide` (§3.2, decision 0022) renders the DSL reference from `spec/data/` so core `chdf` stays free of reference prose. Previously, `guide()` printed raw TypeScript call signatures for constructors, terminals, operators/reductions, and built-in accessors without explaining what each function does in plain English, did not cover the folded v0.5 toolkit helpers (`createModel`, `summarize`, `rollup`, `fromRequest`, `toLocal`, `toSource`, `parseSource`, `ts.*`, `exact.*`, `seal`), and offered no programmatic lookup API for editors, REPLs, CLIs, or provisioned analyst workspaces.

In addition, many methods in `spec/contracts.ts` lacked JSDoc comments, leaving IDE and Monaco hover popups showing raw signatures without plain-English descriptions.

## Decisions

1. **Normative explanation table (`spec/data/docs.json`).**
   - Add `spec/data/docs.json` containing concise plain-English explanations (and short examples) for every constructor, verb, terminal, operator/reduction, built-in accessor, and folded/sub-entry helper (`createModel`, `defineModel`, `summarize`, `rollup`, `validateRequest`, `fromRequest`, `semanticOverlay`, `toLocal`, `toSource`, `parseSource`, `seal`, `pruneHashes`, `ts.*`, `exact.*`).
   - `tools/data.ts` (`docsProblems()`, run by the `xref` gate) enforces exact key parity between `spec/data/docs.json` and `signatures.json`, `verbs.json`, and `functions.json`, plus non-empty sentence summaries, so explanations cannot drift from the contracts.
   - `spec/data/docs.json` is imported **only** by `src/guide.ts` (`chdf/guide`). Core `chdf` imports zero bytes from it (`coreData` stays strictly `["cells.json", "fixes.json"]`).

2. **Programmatic optional lookup and extensibility API on `chdf/guide`.**
   - Extend `chdf/guide` (`spec/contracts.ts`, `src/guide.ts`, `dist/guide.d.ts`) with four pure (L10) exports alongside `guide(options?)`:
     - `functionDocs(extra?: CustomDocs): readonly FunctionDoc[]` — structured, frozen reference list for every chdf function, optionally merged with caller-supplied explanations (`extra`) for workspace or domain `pipe()` helpers.
     - `lookupDoc(name: string, extra?: CustomDocs): readonly FunctionDoc[]` — exact lookup by bare name (`"wavg"`, `"filter"`, `"dt.floor"`, `"createModel"`) or qualified name (`"Frame.filter"`, `"r.wavg"`, `"ts.rollingStats"`).
     - `searchDocs(query: string, extra?: CustomDocs): readonly FunctionDoc[]` — case-insensitive search across names, categories, summaries, and signatures.
     - `help(name?: string, extra?: CustomDocs): string` — concise plain-English explanation block for a named function (with near-match suggestions when unknown), or the full `guide({ extra })` when omitted.
   - `guide(options?: GuideOptions): string` stays backward-compatible when called with no arguments, now includes plain-English explanations beside constructors, verbs, terminals, operators/reductions, built-ins, and toolkit helpers, and appends a `## Custom Functions` section when `options.extra` is provided.
   - Register the four new `chdf/guide` exports in `dogfood/coverage.ts` (`elsewhere`) and regenerate `dogfood/golden/surface.txt`.

3. **Zero-runtime-cost IDE JSDoc in `spec/contracts.ts`.**
   - Add concise one-line JSDoc summaries to previously undocumented verbs, operators, kernels, and built-in accessors in `spec/contracts.ts` so TypeScript editors (VS Code, Cursor, Monaco) display plain-English explanations on hover even without importing `chdf/guide`.

4. **CLI (`chdf guide`) and Playground (`demo/`) integration.**
   - Add `chdf guide [name | --search <query>]` to `src/cli.ts` and `tools/guide.ts`.
   - Import `chdf/guide` in `demo/` so Monaco hover/autocomplete popups automatically attach plain-English explanations, `Available ⌘K` searches every function in the library, and `help(name?)` works inside the Playground editor.

## Consequences

- `core.gzip` is unchanged (0 B added to `chdf`, `chdf/sealed`, `chdf/arrow`).
- `guide.gzip` grows to include `spec/data/docs.json` and is re-pinned in `BUDGETS.md` and `test/guide.test.ts` (still well under 25 kB gzipped and loaded only when `chdf/guide` is explicitly imported).
- Teams provisioning custom analyst pages or reusable `pipe()` helpers can pass custom `extra` explanations into `guide()`, `help()`, `functionDocs()`, `lookupDoc()`, and `searchDocs()` alongside every built-in chdf function.
