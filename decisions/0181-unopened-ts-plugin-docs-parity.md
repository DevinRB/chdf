# 0181. UnopenedTable, ts-plugin, docs.json, and `ModelOverlay` JSDoc parity

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #568, decisions 0100, 0119, 0178, 0180

## Context

Audit of `v0.4.0-beta.0` (#568) found a set of concrete parity and documentation defects across `UnopenedTable`, `@chdf/chdf/ts-plugin`, `spec/data/docs.json`, `src/guide.ts`, and `spec/contracts.ts`:

1. `UnopenedTable` (`src/frame.ts`) and `FRAME_VERB_METHODS` (`src/ts-plugin.ts`) omitted the five `0.4.0` `Frame` verbs (`qualify`, `unionByName`, `dedup`, `dropMatching`, `renameWith`), causing unopened tables to throw raw JavaScript `TypeError` instead of `ChdfError("E-UNOPENED")` and depriving those chains of formula context in the TypeScript language service plugin.
2. `templateTagKind` in `src/ts-plugin.ts` only recognized literal identifier tags `expr` and `where`, missing aliased imports (`import { expr as e, where as w }`) and namespace accesses (`chdf.expr`, `chdf.where`), and `simplifyChdfQuickInfo` truncated hover display signatures at 180 characters, cutting multi-argument chdf signatures mid-parameter.
3. `spec/data/docs.json` carried a phantom `defineModel` helper, outdated `summarize` (`housing.default.uk_price_paid`) and `fromRequest` (`table:`) examples, and lacked documentation entries for `one`, `maybeOne` (also absent from `signatures.json` terminals in `tools/data.ts`), `toMarkdown`, `toSerializableRows`, `toJsonSchema`, `r2`, `s3Tables`, `icebergS3`, `catalogTable`, `frameFromSource`, `createChdbTransport`, and `sealedTypesOf`. Meanwhile, `searchDocs()` returned an empty list with no hint when queried for unloaded domain pack namespaces.
4. `ModelOverlay`'s JSDoc in `spec/contracts.ts` claimed single-level table keys were accepted for single-database models, contradicting both the `ModelOverlay<C>` type definition itself and `src/model.ts`, which require two-level `{ [db]: { [table]: TableSemanticDef } }`.

## Decision

1. Update `ModelOverlay`'s JSDoc in `spec/contracts.ts` to document the two-level `{ [db]: { [table]: TableSemanticDef } }` shape enforced by both the TypeScript type and `src/model.ts`.
2. Trap all `Frame` methods on `UnopenedTable.prototype` (adding `qualify`, `unionByName`, `dedup`, `dropMatching`, and `renameWith`) and guard against future drift with a test parsing `interface Frame` directly from `spec/contracts.ts`.
3. Update `src/ts-plugin.ts` to include the five verbs in `FRAME_VERB_METHODS`, recognize aliased and namespace `expr`/`where` template tags via the TypeScript `TypeChecker` (with AST fallback), collapse verbose `SchemaOfSpec<...>` wrappers, and raise hover display truncation to 400 characters at clean token boundaries.
4. Sync `tools/data.ts` (`one`, `maybeOne` terminals), `spec/data/signatures.json`, and `spec/data/docs.json`, and emit unloaded-pack guidance (`import "@chdf/chdf/guide/packs"`) from both `help()` and `searchDocs()` when no match is found for an unloaded domain pack namespace.
