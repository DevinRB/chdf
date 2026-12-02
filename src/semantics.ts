// Thin registry shared between `src/catalog.ts`, `src/frame.ts`, and `src/model.ts`
// (spec §3.2, §4.3; decisions 0082, 0097), keeping semantic-model helpers tree-shakeable
// when unused by a `chdf` consumer.

import type { CatalogSnapshot } from "../spec/contracts.ts";

const CATALOG_SEMANTICS = new WeakMap<object, readonly CatalogSnapshot["tables"][number][]>();
const FRAME_PINNED = new WeakMap<object, ReadonlySet<string>>();
const EMPTY_SET: ReadonlySet<string> = /* @__PURE__ */ new Set();

export const FRAME_BRAND = Symbol.for("chdf.frame");

export function registerCatalogSemantics(cat: object, tables: readonly CatalogSnapshot["tables"][number][]): void {
  CATALOG_SEMANTICS.set(cat, tables);
}

export function catalogSemantics(cat: unknown): readonly CatalogSnapshot["tables"][number][] | undefined {
  return cat !== null && typeof cat === "object" ? CATALOG_SEMANTICS.get(cat) : undefined;
}

export function registerFramePinned(frame: object, pinned: ReadonlySet<string>): void {
  if (pinned.size) FRAME_PINNED.set(frame, pinned);
}

export function framePinned(frame: unknown): ReadonlySet<string> {
  return frame !== null && typeof frame === "object" ? (FRAME_PINNED.get(frame) ?? EMPTY_SET) : EMPTY_SET;
}

export function isFrame(value: unknown): boolean {
  return value !== null && typeof value === "object" && (value as Record<symbol, unknown>)[FRAME_BRAND] === true;
}
