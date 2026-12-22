// The plan: structure only (spec §3.1). These are the plan nodes that are built,
// with the same shapes as `PlanNode` in the contracts. `view`, `inline` and
// `rawQuery` have no builder yet, so they are not here and `loadPlan` refuses them.

import type { Duration, FixedDuration, JoinCardinality, LawRequirement, Roles, SampleSpec } from "../spec/contracts.ts";
import type { Node, SortKey } from "./expr.ts";

export type { SampleSpec, SortKey };

export type Named = readonly [name: string, value: Node];

export interface Bucket {
  readonly on: Node;
  readonly every: Duration;
  readonly tz?: string;
  readonly label: "left" | "right";
  readonly fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCap?: FixedDuration };
}

export type PlanNode =
  | { readonly kind: "scan"; readonly database: string; readonly table: string; readonly final: boolean; readonly sample?: SampleSpec }
  | { readonly kind: "view"; readonly database: string; readonly name: string; readonly args: readonly (readonly [string, Node])[] }
  | { readonly kind: "inline"; readonly param: string; readonly columns: readonly (readonly [string, string])[] }
  | { readonly kind: "rawQuery"; readonly parts: readonly (string | Node)[] }
  | { readonly kind: "filter"; readonly source: PlanNode; readonly predicates: readonly Node[] }
  | { readonly kind: "project"; readonly source: PlanNode; readonly mode: "select" | "assign"; readonly exprs: readonly Named[] }
  | { readonly kind: "drop"; readonly source: PlanNode; readonly names: readonly string[] }
  | { readonly kind: "rename"; readonly source: PlanNode; readonly pairs: readonly (readonly [from: string, to: string])[] }
  | {
      readonly kind: "aggregate";
      readonly source: PlanNode;
      readonly keys: readonly Named[];
      readonly bucket: Bucket | null;
      readonly measures: readonly Named[];
      readonly dropNullKeys: boolean;
      readonly modifier?: "rollup" | "cube";
    }
  | { readonly kind: "distinct"; readonly source: PlanNode }
  | { readonly kind: "sort"; readonly source: PlanNode; readonly keys: readonly SortKey[] }
  | { readonly kind: "limit"; readonly source: PlanNode; readonly n: number; readonly offset: number }
  | { readonly kind: "limitBy"; readonly source: PlanNode; readonly n: number; readonly offset: number; readonly by: readonly string[] }
  | {
      readonly kind: "join";
      readonly how: "inner" | "left" | "full" | "semi" | "anti" | "cross";
      readonly left: PlanNode;
      readonly right: PlanNode;
      readonly on: readonly string[];
      readonly where: readonly Node[];
      readonly nullsEqual: boolean;
      readonly expect: JoinCardinality;
      readonly validate: boolean;
      readonly rightSuffix: string;
      /** `knownAt: "later"`: the two sides' `knownAt` columns, the later of which the left side's column holds (decision 0062). */
      readonly knownAt?: readonly [left: string, right: string];
      /** `recordedAt: "later"`: the two sides' `recordedAt` columns, the later of which the left side's column holds (decision 0159). */
      readonly recordedAt?: readonly [left: string, right: string];
    }
  | {
      readonly kind: "asofJoin";
      readonly how: "left" | "inner";
      readonly left: PlanNode;
      readonly right: PlanNode;
      readonly on: readonly string[];
      readonly time: readonly [left: string, right: string];
      readonly direction: "backward" | "forward";
      readonly allowExact: boolean;
      readonly tolerance: FixedDuration | null;
      readonly tieBreak: readonly SortKey[] | "unique";
      readonly validate: { readonly valid: Node; readonly statusAs: string } | null;
      readonly recordedAt?:
        | { readonly left: string; readonly right: string; readonly allowExact: boolean }
        | { readonly right: string; readonly cutoff: Node; readonly allowExact: boolean };
      readonly rightSuffix: string;
    }
  | { readonly kind: "union"; readonly inputs: readonly PlanNode[]; readonly byName?: true; readonly allowMissing?: boolean }
  | { readonly kind: "latestBy"; readonly source: PlanNode; readonly key: readonly Node[]; readonly orderBy: readonly SortKey[] }
  | { readonly kind: "explode"; readonly source: PlanNode; readonly column: string; readonly as: string; readonly outer: boolean }
  | { readonly kind: "unpivot"; readonly source: PlanNode; readonly columns: readonly string[]; readonly nameAs: string; readonly valueAs: string }
  | { readonly kind: "annotate"; readonly source: PlanNode; readonly roles: Roles }
  | { readonly kind: "expect"; readonly source: PlanNode; readonly laws: readonly LawRequirement[] };

export interface Plan {
  readonly irVersion: string;
  readonly root: PlanNode;
  /** The grid a relative time snaps to: written where a cached frame's plan is finished (spec §11.3). */
  readonly quantize?: FixedDuration;
}

export const IR_VERSION = "0.5.0";

/** A string that JSON writes as itself between quotes. */
const BARE = /^[^"\\\u0000-\u001f\ud800-\udfff]*$/;
const text = (value: string): string => (BARE.test(value) ? `"${value}"` : JSON.stringify(value));

/** The keys that have a value, in code-unit order. A node has a handful, and they are seldom out of order by much. */
function keysOf(from: Record<string, unknown>): string[] {
  const keys = Object.keys(from);
  if (keys.length > 16) return keys.filter((key) => from[key] !== undefined).sort();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    // JSON has no undefined: a key without a value is not written.
    if (from[key] === undefined) return keys.filter((k) => from[k] !== undefined).sort();
    let j = i;
    for (; j > 0 && keys[j - 1]! > key; j--) keys[j] = keys[j - 1]!;
    keys[j] = key;
  }
  return keys;
}

/**
 * Canonical JSON (spec §3.1 rule 2): what `JSON.stringify` writes, with the keys of every
 * object in code-unit order. Keys go straight to text: sorting by way of a copy would let
 * JavaScript put an integer-like key such as "2024" first. A loop over an explicit stack of
 * (container, its keys, position), so a deep plan costs no stack and the cost is linear in
 * the size of the plan (L13).
 */
function write(root: unknown): string {
  let out = "";
  const open: unknown[] = [];
  let value = root;
  for (;;) {
    if (typeof value === "string") out += text(value);
    else if (value === null || typeof value !== "object") out += JSON.stringify(value) ?? "null";
    else {
      const keys = Array.isArray(value) ? null : keysOf(value as Record<string, unknown>);
      const first = keys ? keys[0] : 0;
      if ((keys ?? (value as unknown[])).length) {
        out += keys ? `{${text(first as string)}:` : "[";
        open.push(value, keys, 0);
        value = (value as Record<string | number, unknown>)[first as string | number];
        continue;
      }
      out += keys ? "{}" : "[]";
    }
    // That value is written: on to the next entry of the innermost container that has one.
    for (;;) {
      const n = open.length;
      if (!n) return out;
      const from = open[n - 3] as Record<string | number, unknown>;
      const keys = open[n - 2] as string[] | null;
      const at = (open[n - 1] as number) + 1;
      if (at < (keys ?? (from as unknown as unknown[])).length) {
        open[n - 1] = at;
        out += keys ? `,${text(keys[at]!)}:` : ",";
        value = from[keys ? keys[at]! : at];
        break;
      }
      out += keys ? "}" : "]";
      open.length = n - 3;
    }
  }
}

/** UTF-8 JSON with sorted object keys. The same plan always yields the same bytes (L15). */
export function canonicalize(plan: Plan): string {
  return write(plan);
}

/** The canonical text of a part of a plan: what puts the laws of an `expect` node in their one order. */
export const canonicalText: (part: unknown) => string = write;

/**
 * MurmurHash3_x86_128 with seed 0 (Austin Appleby, public domain): the sixteen
 * output bytes in the order the reference writes them, as lower-case hex.
 * Chosen by measurement (decisions/0009, experiments/E7), and fixed for this
 * IR version: `test/plan.test.ts` pins it against the C original.
 */
export function hash128(bytes: Uint8Array): string {
  const n = bytes.length;
  const blocks = n & ~15;
  const word = (i: number): number => bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24);
  let h1 = 0, h2 = 0, h3 = 0, h4 = 0, i = 0;
  for (; i < blocks; i += 16) {
    let k = Math.imul(word(i), 0x239b961b);
    h1 ^= Math.imul((k << 15) | (k >>> 17), 0xab0e9789);
    h1 = (h1 << 19) | (h1 >>> 13);
    h1 = (Math.imul(h1 + h2, 5) + 0x561ccd1b) | 0;
    k = Math.imul(word(i + 4), 0xab0e9789);
    h2 ^= Math.imul((k << 16) | (k >>> 16), 0x38b34ae5);
    h2 = (h2 << 17) | (h2 >>> 15);
    h2 = (Math.imul(h2 + h3, 5) + 0x0bcaa747) | 0;
    k = Math.imul(word(i + 8), 0x38b34ae5);
    h3 ^= Math.imul((k << 17) | (k >>> 15), 0xa1e38b93);
    h3 = (h3 << 15) | (h3 >>> 17);
    h3 = (Math.imul(h3 + h4, 5) + 0x96cd1c35) | 0;
    k = Math.imul(word(i + 12), 0xa1e38b93);
    h4 ^= Math.imul((k << 18) | (k >>> 14), 0x239b961b);
    h4 = (h4 << 13) | (h4 >>> 19);
    h4 = (Math.imul(h4 + h1, 5) + 0x32ac3b17) | 0;
  }
  // The tail: up to fifteen bytes, little-endian into four words, mixed from the last word down.
  let k1 = 0, k2 = 0, k3 = 0, k4 = 0;
  for (; i < n; i++) {
    const at = i - blocks;
    const shifted = bytes[i]! << ((at & 3) << 3);
    if (at < 4) k1 ^= shifted;
    else if (at < 8) k2 ^= shifted;
    else if (at < 12) k3 ^= shifted;
    else k4 ^= shifted;
  }
  const rest = n - blocks;
  if (rest > 12) { k4 = Math.imul(k4, 0xa1e38b93); h4 ^= Math.imul((k4 << 18) | (k4 >>> 14), 0x239b961b); }
  if (rest > 8) { k3 = Math.imul(k3, 0x38b34ae5); h3 ^= Math.imul((k3 << 17) | (k3 >>> 15), 0xa1e38b93); }
  if (rest > 4) { k2 = Math.imul(k2, 0xab0e9789); h2 ^= Math.imul((k2 << 16) | (k2 >>> 16), 0x38b34ae5); }
  if (rest > 0) { k1 = Math.imul(k1, 0x239b961b); h1 ^= Math.imul((k1 << 15) | (k1 >>> 17), 0xab0e9789); }
  h1 ^= n; h2 ^= n; h3 ^= n; h4 ^= n;
  h1 = (h1 + h2 + h3 + h4) | 0; h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  const fmix = (h: number): number => {
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    return h ^ (h >>> 16);
  };
  h1 = fmix(h1); h2 = fmix(h2); h3 = fmix(h3); h4 = fmix(h4);
  h1 = (h1 + h2 + h3 + h4) | 0; h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  // Each word leaves in little-endian byte order, as the reference writes it.
  const hex = (h: number): string => ((((h & 0xff) << 24) | ((h & 0xff00) << 8) | ((h >>> 8) & 0xff00) | (h >>> 24)) >>> 0).toString(16).padStart(8, "0");
  return hex(h1) + hex(h2) + hex(h3) + hex(h4);
}

const utf8 = new TextEncoder();
/** The fingerprint of a value: `hash128` over its canonical JSON. */
export const hashOf = (value: unknown): string => hash128(utf8.encode(write(value)));

/** The hash of each plan node that has been asked for, kept for as long as the node lives. */
const hashes = new WeakMap<PlanNode, string>();

/**
 * A synchronous 128-bit fingerprint of the canonical plan, as 32 hex digits
 * (spec §3.1). It is a Merkle hash: a node's hash is `hash128` of its canonical
 * JSON with each child replaced by that child's hash (`source`; the `left` and
 * `right` of a join; the `inputs` of a union), and the plan's hash is `hash128`
 * of the canonical plan with `root` replaced by the root's hash.
 *
 * Hashes are computed when first asked for and remembered per node, so building
 * a chain costs nothing, and hashing a chain whose source was hashed before
 * costs one node (decisions/0009). Nothing may treat it as proof of equality.
 */
export function planHash(plan: Plan): string {
  return hashOf({ ...plan, root: nodeHash(plan.root) });
}

function nodeHash(root: PlanNode): string {
  // Down to the first node already hashed, then back up. A loop, so a deep chain cannot exhaust the stack:
  // only a join or a union calls again, once for each input.
  const pending: PlanNode[] = [];
  let below: string | undefined;
  for (let node: PlanNode | undefined = root; node && (below = hashes.get(node)) === undefined; node = "source" in node ? node.source : undefined) {
    pending.push(node);
  }
  for (let node = pending.pop(); node; node = pending.pop()) {
    below = hashOf(
      "source" in node ? { ...node, source: below } : "left" in node ? { ...node, left: nodeHash(node.left), right: nodeHash(node.right) } : "inputs" in node ? { ...node, inputs: node.inputs.map(nodeHash) } : node,
    );
    hashes.set(node, below);
  }
  return below!;
}
