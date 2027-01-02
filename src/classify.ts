// Classified strings (spec §3.1 rule 8, L8). A string reaches SQL text only as
// one of these four, and each has a grammar. Everything else is a bound value.

import type { FnName, Ident, ParamName, TypeText } from "../spec/contracts.ts";
import { fail, nearest } from "./errors.ts";
import type { RType } from "./types.ts";

/** A lone surrogate has no UTF-8 encoding, so it would not arrive as what was written. */
export const illFormed = (text: string): boolean => /\p{Surrogate}/u.test(text);

const show = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : String(value));

/**
 * A database, table, column or alias name. Any text the server can hold is a
 * name, `http.route` and `sel\`ect` included: what makes one safe is that it is
 * always emitted quoted (`quote` in sql.ts), never that it looks harmless.
 */
export function ident(name: unknown): Ident {
  if (typeof name !== "string" || name === "" || name.includes("\0") || illFormed(name)) return fail("E-NAME", `${show(name)} is not a name.`);
  return name as Ident;
}

/** A dictionary reference: `"name"` or `"database.name"` (O-20, decision 0111). */
export function dictName(name: unknown): string {
  if (typeof name !== "string" || name === "" || name.includes("\0") || illFormed(name)) {
    return fail("E-NAME", `${show(name)} is not a dictionary name.`);
  }
  const parts = name.split(".");
  if (parts.length > 2 || parts.some((p) => p === "" || p.startsWith("_chdf_"))) {
    return fail("E-NAME", `${show(name)} is not a valid dictionary name (expected "name" or "database.name").`);
  }
  return name;
}

const WORD = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A server function name. The grammar is the floor: the server's list, or the safe-mode allow-list, is checked where one is known. */
export function fnName(name: unknown): FnName {
  if (typeof name !== "string" || !WORD.test(name)) return fail("E-NAME", `${show(name)} is not a function name.`);
  return name as FnName;
}

/** The functions a server lists (contracts: `ServerFunctions`), as a catalog snapshot gives them, read for checking. */
export interface Functions {
  readonly scalar: ReadonlySet<string>;
  readonly aggregate: ReadonlySet<string>;
  readonly combinators: readonly string[];
}

/** A parsed ClickHouse server version (`major.minor[.patch[.build]]`), excluding synthetic offline sentinels (decision 0258, #789). */
export interface ParsedServerVersion {
  readonly raw: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly build?: number;
}

/** Parse a real ClickHouse server version string (returns `undefined` for synthetic sentinels like `"offline-ddl"` or `"unknown"`). */
export function parseClickHouseVersion(raw: string | undefined): ParsedServerVersion | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^\s*(\d+)\.(\d+)(?:\.(\d+)(?:\.(\d+))?)?(?:[-+].*)?\s*$/.exec(raw);
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  const build = m[4] !== undefined ? Number(m[4]) : undefined;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  return Object.freeze(build !== undefined ? { raw: raw.trim(), major, minor, patch, build } : { raw: raw.trim(), major, minor, patch });
}

/** True when `v` is at least `major.minor.patch` (semver-style numeric tuple compare). */
export function versionAtLeast(v: ParsedServerVersion, major: number, minor: number, patch = 0): boolean {
  if (v.major !== major) return v.major > major;
  if (v.minor !== minor) return v.minor > minor;
  return v.patch >= patch;
}

/** A parsed catalog dictionary entry used by `dictGet` builder and Pass 1 validation (O-20, decision 0111, decision 0258). */
export interface ResolvedDictionary {
  readonly database: string;
  readonly name: string;
  readonly fullName: string;
  readonly keys: readonly { readonly name: string; readonly typeText: string; readonly rt: RType }[];
  readonly attributes: ReadonlyMap<string, { readonly name: string; readonly typeText: string; readonly rt: RType }>;
  readonly layout?: string;
  readonly range?: readonly [min: string, max: string];
}

/** The calls of a plan that `loadPlan` read in safe mode and found in its allow-list. */
export const allowedCalls = new WeakSet<object>();

/** The functions of the server a catalog's snapshot was pulled from, kept by the columns a frame's sources hold for each of its tables. */
export const serverFunctions = new WeakMap<object, Functions>();

/** Parsed ClickHouse server version attached to catalog table columns (L2-safe, zero properties on namespaces; decision 0258, #789). */
export const catalogServerVersion = /* @__PURE__ */ new WeakMap<object, ParsedServerVersion>();

/** Catalog dictionaries keyed by table source columns (L2-safe, zero properties on namespaces). */
export const catalogDictionaries = new WeakMap<object, readonly ResolvedDictionary[]>();

/** Catalog dictionaries attached to a frame's `c` namespace for deferred `dictGet()` resolution (L2-safe). */
export const scopeDictionaries = new WeakMap<object, readonly ResolvedDictionary[]>();

/** Catalog dictionaries propagated onto expressions derived from a catalog frame for eager `dictGet()` typing. */
export const exprDictionaries = new WeakMap<object, readonly ResolvedDictionary[]>();

/** Resolve `"database.name"` or unambiguous `"name"` against the available catalog dictionaries. */
export function resolveDictionary(ref: string, lists: Iterable<readonly ResolvedDictionary[]>): ResolvedDictionary {
  const byFull = new Map<string, ResolvedDictionary>();
  for (const list of lists) for (const d of list) byFull.set(d.fullName, d);
  const all = [...byFull.values()];
  if (!all.length) {
    return fail("E-NAME", `Dictionary ${JSON.stringify(ref)} not found in catalog (this frame has no catalog dictionaries).`, {
      suggestion: "Create the frame from a catalog snapshot that includes the dictionary (re-run chdf pull).",
    });
  }
  if (ref.includes(".")) {
    const found = byFull.get(ref);
    if (found) return found;
    const near = nearest(ref, all.map((d) => d.fullName));
    return fail("E-NAME", `Dictionary ${JSON.stringify(ref)} not found in catalog.`, {
      suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : `Available dictionaries: ${all.map((d) => d.fullName).join(", ")}.`,
    });
  }
  const matches = all.filter((d) => d.name === ref);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    return fail("E-NAME", `Dictionary ${JSON.stringify(ref)} is ambiguous across databases: ${matches.map((d) => d.fullName).join(", ")}.`, {
      suggestion: `Qualify the dictionary name, e.g. ${JSON.stringify(matches[0]!.fullName)}.`,
    });
  }
  const near = nearest(ref, all.map((d) => d.name));
  return fail("E-NAME", `Dictionary ${JSON.stringify(ref)} not found in catalog.`, {
    suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : `Available dictionaries: ${all.map((d) => d.fullName).join(", ")}.`,
  });
}

/** An aggregate by the server's list: one it lists, or one with combinators after it (`sumIf`, `sumOrNull`, `uniqStateIf`). */
const aggregates = (name: string, functions: Functions, depth = 0): boolean =>
  functions.aggregate.has(name) || (depth < 8 && functions.combinators.some((one) => name.length > one.length && name.endsWith(one) && aggregates(name.slice(0, -one.length), functions, depth + 1)));

/**
 * A function name held to each server list known (§3.1 rule 8): a scalar for `fn`, an aggregate for `aggFn`. A server
 * aggregate called as a scalar would make the whole query an aggregation, so either way round is `E-TYPE`.
 */
export function checkFunction(name: string, aggregate: boolean, lists: ReadonlySet<Functions>, allowed = false): void {
  // Pure ClickHouse tuple() constructor (nest(), ADR 0250) and MVTEncode aggregate (mvtTileQuery(), ADR 0263) need no catalog lookup.
  if ((!aggregate && name === "tuple") || (aggregate && name === "MVTEncode")) return;
  // A plan that arrived from outside names a function its reader allowed, and that is the check where no list is known (L11).
  if (!lists.size && !allowed) fail("E-NAME", `${aggregate ? "aggFn" : "fn"}.${name} requires validation against the server's function list, but this frame has no catalog function list.`, { suggestion: "Create the frame from a catalog snapshot that includes the server's functions (re-run chdf pull)." });
  for (const functions of lists) {
    const scalar = functions.scalar.has(name);
    const reduces = !scalar && aggregates(name, functions);
    if (aggregate ? reduces : scalar) continue;
    if (scalar || reduces) fail("E-TYPE", `${name} is ${scalar ? "a scalar function, not an aggregate" : "an aggregate function, not a scalar"} on this server.`, { suggestion: `Call it with ${scalar ? "fn" : "aggFn"}.${name}.` });
    fail("E-NAME", `Unknown server function ${JSON.stringify(name)}.`, { suggestion: "Use a function name present in the server's catalog (names are case-sensitive)." });
  }
}

/** A query-parameter or lambda-variable name. */
export function paramName(name: unknown): ParamName {
  if (typeof name !== "string" || !WORD.test(name)) return fail("E-NAME", `${show(name)} is not a parameter name.`);
  return name as ParamName;
}

const JSON_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
/** A dotted JSON subcolumn path (L8: ASCII identifier segments only, never spliceable SQL). */
export function jsonPathName(path: unknown): string {
  if (typeof path !== "string" || !JSON_PATH.test(path)) {
    return fail("E-TYPE", `${show(path)} is not a valid JSON path (expected dot-separated identifier segments like "a.b_1").`);
  }
  return path;
}

const COLLATION = /^[A-Za-z][A-Za-z0-9_]*$/;
/** A ClickHouse sort collation name (S19, L8: ASCII letters/digits/underscore starting with a letter). */
export function collationName(name: unknown): string {
  if (typeof name !== "string" || !COLLATION.test(name)) {
    return fail("E-TYPE", `${show(name)} is not a valid collation name (expected [A-Za-z][A-Za-z0-9_]*, e.g. "en" or "utf8_general_ci").`);
  }
  return name;
}

// A type is `Name` or `Name(arguments)`. Inside the parentheses are names, backticked dotted paths
// (for JSON(SHARED `a.b` T)), numbers, quoted strings, commas and `=`, and every parenthesis is opened
// by a name and closed. Nothing else is a token: no comment, semicolon, brace or operator.
const TOKEN = /([A-Za-z_][A-Za-z0-9_]*)|(`(?:[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)`)|-?\d+(?:\.\d+)?|'(?:[^'\\]|\\[^])*'|[(),=]| /y;

/** A server type string: exactly one type, and nothing after it. */
export function typeText(text: unknown): TypeText {
  const bad = (): never => fail("E-TYPE", `${show(text)} is not a type.`);
  if (typeof text !== "string" || text.startsWith(" ") || text.endsWith(" ")) return bad();
  let depth = 0;
  let previous = "";
  let lastName = "";
  const heads: string[] = [];
  let closed = false;
  for (let at = 0; at < text.length; ) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(text);
    if (!m) return bad();
    at = TOKEN.lastIndex;
    const token = m[0];
    if (token === " ") continue;
    if (closed) return bad();
    if (depth === 0 && (previous === "" ? !m[1] : token !== "(")) return bad();
    if (m[2] && (depth === 0 || heads[heads.length - 1] !== "JSON")) return bad();
    if (token === "(") {
      if (previous !== "name") return bad();
      heads.push(lastName);
      depth++;
    } else if (token === ")") {
      heads.pop();
      if (--depth === 0) closed = true;
    }
    if (m[1]) lastName = m[1];
    previous = m[1] ? "name" : m[2] ? "path" : token;
  }
  if (depth !== 0 || previous === "") return bad();
  return text as TypeText;
}

const RESERVED = "_chdf_";

/** A name a user writes: an alias, a renamed column, a key. */
export function userName(name: unknown, what: string): string {
  if (typeof name !== "string" || name.length === 0) return fail("E-NAME", `${what} needs a name.`);
  if (name.startsWith(RESERVED)) fail("E-NAME", `Names that begin with ${RESERVED} are reserved (§10): ${name}.`);
  return name;
}
