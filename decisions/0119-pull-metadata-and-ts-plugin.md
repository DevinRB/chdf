# 0119 — Enriched `chdf pull` autocomplete metadata, typed `fn`/`aggFn` suggestions, and `@chdf/chdf/ts-plugin`

**Status:** Accepted
**Date:** 2026-12-07
**Issues:** #358, #359

## Context

Four concrete IDE autocomplete and hover gaps remained outside the browser Playground (`demo/src/editor.ts`):

1. **Integer/code value hints:** Static value autocomplete (`Suggest<H>`) existed only on `TStr<Hint>` for declared string domains; low-cardinality integer code columns (e.g. HTTP status codes, enum-like `UInt8` codes) and observed domains from `chdf pull --profile` did not suggest values in editors.
2. **JSDoc metadata on committed catalogs:** `typesOf()` already supported `docs: true`, and `chdf pull` enabled it by default, but `tools/pull.ts` omitted `{ docs: true }` and `columnJsDoc()` did not preview observed values.
3. **`fn.*` and `aggFn.*` autocomplete:** Both namespaces were bare `{ readonly [name: string]: ... }` index signatures with zero editor completion for common ClickHouse functions.
4. **IDE hover & template-literal IntelliSense:** Outside the Playground SPA, hovering `Frame<...>` in VS Code showed raw expanded structural types, and ``expr`...` `` / ``where`...` `` tagged templates had zero column/built-in completions or inline syntax diagnostics.

## Decision

1. **Numeric value suggestions (`SuggestNum<H>`):**
   - Extend `TInt<W extends IntWidth = IntWidth, Signed extends boolean = boolean, Hint extends number = number>` with a defaulted `Hint` parameter and `SuggestNum<H> = number extends H ? number : H | (number & {})`.
   - Use `SuggestNum<H>` in `Js<T>` (for `8 | 16 | 32`-bit ints) and `Lit<T>` so editors autocomplete known integer values while accepting any integer/bigint without runtime restriction.
   - Update `typesOf()` in `src/pull.ts` to emit `TInt<bits, signed, ...>` hints for `<= 32`-bit integer columns with declared value lists (up to `MAX_SUGGESTIONS`), support opt-in `{ observed: true }` to also emit observed string/integer value hints and JSDoc previews (preserving `L14/observed` by default so `chdf pull --profile` never alters `.d.ts` unexpectedly), and support optional `{ functions: true }` emission of `<Name>Functions`.
   - Pass `{ docs: true }` in `tools/pull.ts` so `dogfood/catalog.d.ts` carries full JSDoc metadata.
2. **Curated `fn.*` / `aggFn.*` autocomplete:**
   - Define `KnownScalarFn` and `KnownAggFn` unions in `spec/contracts.ts` and type `FnNamespace` / `AggFnNamespace` as `Readonly<Record<Known*, ...>> & { readonly [name: string]: ... }`. Arbitrary ClickHouse functions remain callable via the index signature, with zero runtime overhead and negligible type-check cost.
3. **TypeScript Language Service Plugin (`@chdf/chdf/ts-plugin`):**
   - Ship a zero-runtime-dependency TS Language Service plugin at subpath export `@chdf/chdf/ts-plugin` (`src/ts-plugin.ts`), providing:
     - Concise QuickInfo hover simplification + `chdf/guide` plain-English summaries,
     - Active-frame column, built-in, and reduction completions inside ``expr`...` `` and ``where`...` ``,
     - Inline syntax, reduction-in-`where`, and unknown-column diagnostics inside ``expr`...` `` and ``where`...` `` backed by `parseFormula()`,
     - Curated and optional catalog-driven `fn.*` / `aggFn.*` completion details.

## Consequences

- `chdf pull --profile --types catalog.d.ts` delivers JSDoc metadata plus string and integer/code autocomplete out of the box in every TypeScript editor.
- `fn.` and `aggFn.` autocomplete ~100 common ClickHouse scalar and aggregate functions immediately in plain TypeScript without any plugin.
- Adding `{ "name": "@chdf/chdf/ts-plugin" }` in `tsconfig.json` brings Playground-grade hover simplification and ``expr``/``where`` IntelliSense to VS Code, Cursor, and WebStorm.
- Core bundle (`core.gzip`) and `type cost` remain within `BUDGETS.md` bounds.
