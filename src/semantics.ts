// Thin registry shared between core (`src/catalog.ts`, `src/frame.ts`) and the optional
// `chdf/model` entry point (`src/model.ts`), matching the `src/codec.ts` pattern so `chdf/model`
// stays decoupled from the core SQL compiler bundle (spec §3.2; decision 0082).

import type { CatalogSnapshot } from "../spec/contracts.ts";

const CATALOG_SEMANTICS = new WeakMap<object, readonly CatalogSnapshot["tables"][number][]>();

export const FRAME_BRAND = Symbol.for("chdf.frame");

export function registerCatalogSemantics(cat: object, tables: readonly CatalogSnapshot["tables"][number][]): void {
  CATALOG_SEMANTICS.set(cat, tables);
}

export function catalogSemantics(cat: unknown): readonly CatalogSnapshot["tables"][number][] | undefined {
  return cat !== null && typeof cat === "object" ? CATALOG_SEMANTICS.get(cat) : undefined;
}

export function isFrame(value: unknown): boolean {
  return value !== null && typeof value === "object" && (value as Record<symbol, unknown>)[FRAME_BRAND] === true;
}
