// Static composable column selectors (`cols.*`) desugaring to existing IR nodes (ADR 0250).
// Pure, zero runtime dependencies, L1 non-thenable, L2 frozen, L10-clean.

import type { ColSelector, ColSelectorInput, ColTypeKind, ColsNamespace, FrameRoles } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { takes } from "./takes.ts";
import type { RType } from "./types.ts";

export const COL_SELECTOR_BRAND = Symbol.for("chdf.colSelector");

export interface SelectorCol {
  readonly name: string;
  readonly rt: RType;
}

type SelectorPred = (col: SelectorCol, roles: FrameRoles["roles"] | undefined) => boolean;

interface InternalColSelector {
  readonly [COL_SELECTOR_BRAND]: true;
  readonly label: string;
  readonly test: SelectorPred;
  exclude(...names: readonly string[]): ColSelector<any>;
  and(other: ColSelector<any>): ColSelector<any>;
  intersect(other: ColSelector<any>): ColSelector<any>;
  or(other: ColSelector<any>): ColSelector<any>;
  union(other: ColSelector<any>): ColSelector<any>;
}

const VALID_TYPE_KINDS = /* @__PURE__ */ new Set<string>([
  "int", "float", "decimal", "bool", "string", "date", "time", "enum", "uuid", "ip", "geo", "h3", "array", "map", "tuple", "json", "opaque", "any",
]);

function makeSelector(label: string, test: SelectorPred): ColSelector<any> {
  const obj: InternalColSelector = {
    [COL_SELECTOR_BRAND]: true,
    label,
    test,
    exclude(...names: readonly string[]) {
      const dropSet = new Set<string>();
      for (const n of names) {
        if (typeof n !== "string") fail("E-TYPE", "cols.exclude() expects column name strings.");
        dropSet.add(n);
      }
      return makeSelector(`${label}.exclude(${names.join(",")})`, (col, roles) => !dropSet.has(col.name) && test(col, roles));
    },
    and(other: ColSelector<any>) {
      if (!isColSelector(other)) fail("E-TYPE", "cols.and() expects a ColSelector.");
      const o = other as unknown as InternalColSelector;
      return makeSelector(`(${label} & ${o.label})`, (col, roles) => test(col, roles) && o.test(col, roles));
    },
    intersect(other: ColSelector<any>) {
      return obj.and(other);
    },
    or(other: ColSelector<any>) {
      if (!isColSelector(other)) fail("E-TYPE", "cols.or() expects a ColSelector.");
      const o = other as unknown as InternalColSelector;
      return makeSelector(`(${label} | ${o.label})`, (col, roles) => test(col, roles) || o.test(col, roles));
    },
    union(other: ColSelector<any>) {
      return obj.or(other);
    },
  };
  return Object.freeze(obj) as unknown as ColSelector<any>;
}

/** True when `value` is a `cols.*` selector created by this module (or cross-realm brand). */
export function isColSelector(value: unknown): value is ColSelector<any> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<symbol, unknown>)[COL_SELECTOR_BRAND] === true &&
    typeof (value as { test?: unknown }).test === "function"
  );
}

/** Resolve a `ColSelector` against a frame's columns and optional roles, preserving column order. */
export function resolveColSelector(
  selector: ColSelector<any>,
  columns: readonly SelectorCol[],
  roles: FrameRoles["roles"] | undefined,
  what: string,
  allowEmpty = false,
): string[] {
  if (columns.length === 0) {
    fail("E-TYPE", `${what} with cols.* selector requires a known schema.`);
  }
  const internal = selector as unknown as InternalColSelector;
  const matched: string[] = [];
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i]!;
    if (internal.test(col, roles)) matched.push(col.name);
  }
  if (!allowEmpty && matched.length === 0) {
    fail("E-TYPE", `${what} selector ${internal.label} matched no columns.`, {
      suggestion: "Adjust the selector or ensure the frame has matching columns.",
    });
  }
  return matched;
}

function isTypeSpecLike(v: unknown): v is { readonly rt: RType; readonly text: string } {
  return v !== null && typeof v === "object" && "rt" in v && typeof (v as { text?: unknown }).text === "string";
}

function normalizeMatcher(pattern: unknown, what: string): (name: string) => boolean {
  if (pattern instanceof RegExp) {
    const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
    return (name) => re.test(name);
  }
  if (typeof pattern === "function") {
    return (name) => Boolean((pattern as (n: string) => unknown)(name));
  }
  return fail("E-TYPE", `${what} expects a RegExp or predicate function (name) => boolean.`);
}

export const cols: ColsNamespace = /* @__PURE__ */ Object.freeze({
  all: takes("cols.all", 0, () => makeSelector("cols.all()", () => true)),

  numeric: takes("cols.numeric", 0, () =>
    makeSelector("cols.numeric()", (col) => col.rt.kind === "int" || col.rt.kind === "float" || col.rt.kind === "decimal"),
  ),

  string: takes("cols.string", 0, () =>
    makeSelector("cols.string()", (col) => col.rt.kind === "string"),
  ),

  temporal: takes("cols.temporal", 0, () =>
    makeSelector("cols.temporal()", (col) => col.rt.kind === "date" || col.rt.kind === "time"),
  ),

  measures: takes("cols.measures", 0, () =>
    makeSelector("cols.measures()", (col, roles) => {
      const list = roles?.measures;
      if (!list?.length) return false;
      return list.some(([name]) => name === col.name);
    }),
  ),

  dimensions: takes("cols.dimensions", 0, () =>
    makeSelector("cols.dimensions()", (col, roles) => {
      const list = roles?.dimensions;
      if (!list?.length) return false;
      return list.some(([name]) => name === col.name);
    }),
  ),

  byType: (...kindsOrSpecs: readonly ColSelectorInput[]) => {
    if (kindsOrSpecs.length === 0) fail("E-TYPE", "cols.byType() requires at least one type kind, TypeSpec, or predicate.");
    const checks: ((rt: RType) => boolean)[] = [];
    const labels: string[] = [];
    for (const item of kindsOrSpecs) {
      if (typeof item === "string") {
        if (!VALID_TYPE_KINDS.has(item)) {
          fail("E-TYPE", `cols.byType() unknown type kind ${JSON.stringify(item)}.`, {
            suggestion: `Use one of: ${[...VALID_TYPE_KINDS].filter((k) => k !== "any").join(", ")}.`,
          });
        }
        const kind = item as ColTypeKind;
        checks.push((rt) => rt.kind === kind);
        labels.push(item);
      } else if (isTypeSpecLike(item)) {
        const target = item.rt;
        const baseText = target.text;
        checks.push((rt) => rt.kind === target.kind && rt.nullable === target.nullable && (target.kind === "any" || rt.text === baseText));
        labels.push(target.nullable ? `Nullable(${baseText})` : baseText);
      } else if (typeof item === "function") {
        const fn = item as (rt: RType) => boolean;
        checks.push((rt) => Boolean(fn(rt)));
        labels.push("fn");
      } else {
        fail("E-TYPE", "cols.byType() accepts type kind strings, TypeSpecs from t.*, or predicates.");
      }
    }
    return makeSelector(`cols.byType(${labels.join(",")})`, (col) => checks.some((c) => c(col.rt)));
  },

  matching: takes("cols.matching", 1, (pattern: RegExp | ((name: string) => boolean)) => {
    const pred = normalizeMatcher(pattern, "cols.matching()");
    return makeSelector(`cols.matching(${pattern instanceof RegExp ? String(pattern) : "fn"})`, (col) => pred(col.name));
  }),

  exclude: (...names: readonly string[]) => {
    const dropSet = new Set<string>();
    for (const n of names) {
      if (typeof n !== "string") fail("E-TYPE", "cols.exclude() expects column name strings.");
      dropSet.add(n);
    }
    return makeSelector(`cols.exclude(${names.join(",")})`, (col) => !dropSet.has(col.name));
  },

  prefix: takes("cols.prefix", 1, (p: string) => {
    if (typeof p !== "string" || p.length === 0) fail("E-TYPE", "cols.prefix() requires a non-empty string prefix.");
    return makeSelector(`cols.prefix(${JSON.stringify(p)})`, (col) => col.name.startsWith(p));
  }),

  suffix: takes("cols.suffix", 1, (s: string) => {
    if (typeof s !== "string" || s.length === 0) fail("E-TYPE", "cols.suffix() requires a non-empty string suffix.");
    return makeSelector(`cols.suffix(${JSON.stringify(s)})`, (col) => col.name.endsWith(s));
  }),
}) as unknown as ColsNamespace;
