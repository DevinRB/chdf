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

export interface FrameSnapshot {
  readonly node: unknown;
  readonly cols: readonly { readonly name: string; readonly rt: unknown }[];
}

export interface LocalFrameSnapshot {
  readonly cols: readonly { readonly name: string; readonly rt: unknown }[];
  readonly atMostOneRow: boolean;
  readonly run: () => unknown;
  readonly collect?: () => unknown;
}

const FRAME_DATA = new WeakMap<object, FrameSnapshot>();
const SUBQUERY_FRAME = new WeakMap<object, unknown>();
const LOCAL_FRAME_DATA = new WeakMap<object, LocalFrameSnapshot>();
const LOCAL_FRAME_ALIAS = new WeakMap<object, object>();
const LOCAL_SUBQUERY = new WeakMap<object, object>();

export function registerFrameData(frame: object, node: unknown, cols: readonly { readonly name: string; readonly rt: unknown }[]): void {
  FRAME_DATA.set(frame, { node, cols });
}

export function frameData(frame: unknown): FrameSnapshot | undefined {
  return frame !== null && typeof frame === "object" ? FRAME_DATA.get(frame) : undefined;
}

export function registerSubqueryFrame(node: object, frame: unknown): void {
  SUBQUERY_FRAME.set(node, frame);
}

export function subqueryFrame(node: unknown): unknown {
  return node !== null && typeof node === "object" ? SUBQUERY_FRAME.get(node) : undefined;
}

export function registerLocalFrameData(frame: object, data: LocalFrameSnapshot): void {
  LOCAL_FRAME_DATA.set(frame, data);
}

export function registerLocalFrameAlias(proxy: object, target: object): void {
  const root = unwrapLocalFrame(target);
  if (root !== null && typeof root === "object") {
    LOCAL_FRAME_ALIAS.set(proxy, root);
    const data = LOCAL_FRAME_DATA.get(root);
    if (data) LOCAL_FRAME_DATA.set(proxy, data);
  }
}

export function unwrapLocalFrame<T>(frame: T): T {
  let cur: unknown = frame;
  while (cur !== null && typeof cur === "object") {
    const next = LOCAL_FRAME_ALIAS.get(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return cur as T;
}

export function localFrameData(frame: unknown): LocalFrameSnapshot | undefined {
  if (frame === null || typeof frame !== "object") return undefined;
  return LOCAL_FRAME_DATA.get(frame) ?? LOCAL_FRAME_DATA.get(unwrapLocalFrame(frame));
}

export function registerLocalSubquery(node: object, frame: object): void {
  const root = unwrapLocalFrame(frame);
  LOCAL_SUBQUERY.set(node, root !== null && typeof root === "object" ? root : frame);
}

export function localSubquery(node: unknown): object | undefined {
  if (node === null || typeof node !== "object") return undefined;
  const sub = LOCAL_SUBQUERY.get(node);
  return sub ? unwrapLocalFrame(sub) : undefined;
}

export interface TableSemantics {
  readonly facts: unknown;
  readonly proof: unknown;
}

const TABLE_SEMANTICS = new WeakMap<object, TableSemantics>();

export function registerTableSemantics(table: object, sem: TableSemantics): void {
  TABLE_SEMANTICS.set(table, sem);
}

export function tableSemantics(table: unknown): TableSemantics | undefined {
  return table !== null && typeof table === "object" ? TABLE_SEMANTICS.get(table) : undefined;
}

const TABLE_RTYPES = new WeakMap<object, ReadonlyMap<string, unknown>>();

export function registerTableRTypes(table: object, rtypes: ReadonlyMap<string, unknown>): void {
  if (rtypes.size > 0) TABLE_RTYPES.set(table, rtypes);
}

export function tableRTypes(table: unknown): ReadonlyMap<string, unknown> | undefined {
  return table !== null && typeof table === "object" ? TABLE_RTYPES.get(table) : undefined;
}
