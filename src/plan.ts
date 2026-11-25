// The plan: structure only (spec §3.1). These are the plan nodes built so far,
// with the same shapes as `PlanNode` in the contracts.

import type { Node } from "./expr.ts";

export interface SortKey {
  readonly expr: Node;
  readonly dir: "asc" | "desc";
  /** Always explicit (S2). */
  readonly nulls: "first" | "last";
}

export type Named = readonly [name: string, value: Node];

export type PlanNode =
  | { readonly kind: "scan"; readonly database: string; readonly table: string; readonly final: false }
  | { readonly kind: "filter"; readonly source: PlanNode; readonly predicates: readonly Node[] }
  | { readonly kind: "project"; readonly source: PlanNode; readonly mode: "select" | "assign"; readonly exprs: readonly Named[] }
  | { readonly kind: "drop"; readonly source: PlanNode; readonly names: readonly string[] }
  | { readonly kind: "rename"; readonly source: PlanNode; readonly pairs: readonly (readonly [from: string, to: string])[] }
  | {
      readonly kind: "aggregate";
      readonly source: PlanNode;
      readonly keys: readonly Named[];
      readonly bucket: null;
      readonly measures: readonly Named[];
      readonly dropNullKeys: boolean;
    }
  | { readonly kind: "distinct"; readonly source: PlanNode }
  | { readonly kind: "sort"; readonly source: PlanNode; readonly keys: readonly SortKey[] }
  | { readonly kind: "limit"; readonly source: PlanNode; readonly n: number; readonly offset: number };

export interface Plan {
  readonly irVersion: string;
  readonly root: PlanNode;
}

export const IR_VERSION = "0.5.0";

/** UTF-8 JSON with sorted object keys. The same plan always yields the same bytes (L15). */
export function canonicalize(plan: Plan): string {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) out[key] = sorted((value as Record<string, unknown>)[key]);
      return out;
    }
    return value;
  };
  return JSON.stringify(sorted(plan));
}

/**
 * A synchronous 128-bit fingerprint of the canonical plan (spec §3.1).
 *
 * [HYP E7] The function is a stand-in: two FNV-1a passes with different offsets
 * over the canonical bytes. Experiment E7 picks the real one and makes it a
 * Merkle hash. Nothing may treat it as proof of equality.
 */
export function planHash(plan: Plan): string {
  const bytes = new TextEncoder().encode(canonicalize(plan));
  const mask = (1n << 64n) - 1n;
  const prime = 0x100000001b3n;
  const pass = (offset: bigint): string => {
    let hash = offset;
    for (const byte of bytes) hash = ((hash ^ BigInt(byte)) * prime) & mask;
    return hash.toString(16).padStart(16, "0");
  };
  return pass(0xcbf29ce484222325n) + pass(0x84222325cbf29ce4n);
}
