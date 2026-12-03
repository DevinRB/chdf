# 0101: Publish on npm under the scoped package `@chdf/chdf`

2026-12-02 · accepted

## Context

When attempting the initial `0.1.0-beta.0` publish of the unscoped package name `chdf`, the npm registry rejected the `PUT` request with `E403`:

> Package name too similar to existing packages chai,cids,cmdk,code,conf

npm's publish-time name-similarity filter blocks new unscoped short names within edit distance 2 of popular existing packages (even when `npm view chdf` returns `404 Not Found`).

The owner created the free public npm organization `chdf` and chose the scoped package name **`@chdf/chdf`**.

## Decisions

1. **Published npm package name is `@chdf/chdf`.**
   - `package.json` sets `"name": "@chdf/chdf"`.
   - The five subpath entry points (decision 0097) resolve under that package name:
     - `@chdf/chdf`
     - `@chdf/chdf/sealed`
     - `@chdf/chdf/arrow`
     - `@chdf/chdf/seal`
     - `@chdf/chdf/guide`
   - `chdf pull --types` (`src/cli.ts`) defaults its generated import path (`--contracts`) to `"@chdf/chdf"`.
   - Runtime hints in `src/connect.ts`, `src/result.ts`, and `src/probe.ts`, the guide example in `tools/data.ts` (`spec/data/signatures.json`), the Playground's copyable sealed client snippet (`demo/src/app.ts`), `.github/workflows/release.yml`, `test/pack.test.ts`, and user-facing docs (`README.md`, `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, `NOTICE`) use `@chdf/chdf` and `@chdf/chdf/*`.

2. **Project identity, CLI binary, and canonical source syntax stay `chdf`.**
   - The CLI binary in `package.json` remains `"bin": { "chdf": "dist/cli.js" }`. Because the package short name matches the binary name, both `npx @chdf/chdf <command>` (without installing) and `npx chdf <command>` (when installed in a project) work directly.
   - The canonical source header (`spec/source.ebnf`, `chdf 1 ...`), error class (`ChdfError`), repository (`DevinRB/chdf`), Playground URL, and internal surface-coverage ledger labels (`dogfood/golden/surface.txt`) remain unchanged.

## Consequences

- Public npm publishing succeeds immediately under `@chdf/chdf` with `--access public` and OIDC Trusted Publishing (`release.yml`).
- Consumers install `@chdf/chdf` (`npm install @chdf/chdf`) and import from `"@chdf/chdf"` (or its four subpaths), while running `chdf` / `npx @chdf/chdf` on the command line.
- Bundle sizes, runtime exports, contract types, and semantic laws are unaffected.
