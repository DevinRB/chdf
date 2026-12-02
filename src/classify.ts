// Classified strings (spec §3.1 rule 8, L8). A string reaches SQL text only as
// one of these four, and each has a grammar. Everything else is a bound value.

import type { FnName, Ident, ParamName, TypeText } from "../spec/contracts.ts";
import { fail } from "./errors.ts";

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

/** The calls of a plan that `loadPlan` read in safe mode and found in its allow-list. */
export const allowedCalls = new WeakSet<object>();

/** The functions of the server a catalog's snapshot was pulled from, kept by the columns a frame's sources hold for each of its tables. */
export const serverFunctions = new WeakMap<object, Functions>();

/** An aggregate by the server's list: one it lists, or one with combinators after it (`sumIf`, `sumOrNull`, `uniqStateIf`). */
const aggregates = (name: string, functions: Functions, depth = 0): boolean =>
  functions.aggregate.has(name) || (depth < 8 && functions.combinators.some((one) => name.length > one.length && name.endsWith(one) && aggregates(name.slice(0, -one.length), functions, depth + 1)));

/**
 * A function name held to each server list known (§3.1 rule 8): a scalar for `fn`, an aggregate for `aggFn`. A server
 * aggregate called as a scalar would make the whole query an aggregation, so either way round is `E-TYPE`.
 */
export function checkFunction(name: string, aggregate: boolean, lists: ReadonlySet<Functions>, allowed = false): void {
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

// A type is `Name` or `Name(arguments)`. Inside the parentheses are names, numbers,
// quoted strings, commas and `=`, and every parenthesis is opened by a name and closed.
// Nothing else is a token: no comment, semicolon, backtick, brace or operator.
const TOKEN = /([A-Za-z_][A-Za-z0-9_]*)|-?\d+(?:\.\d+)?|'(?:[^'\\]|\\[^])*'|[(),=]| /y;

/** A server type string: exactly one type, and nothing after it. */
export function typeText(text: unknown): TypeText {
  const bad = (): never => fail("E-TYPE", `${show(text)} is not a type.`);
  if (typeof text !== "string" || text.startsWith(" ") || text.endsWith(" ")) return bad();
  let depth = 0;
  let previous = "";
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
    if (token === "(") {
      if (previous !== "name") return bad();
      depth++;
    } else if (token === ")" && --depth === 0) closed = true;
    previous = m[1] ? "name" : token;
  }
  if (depth !== 0 || previous === "") return bad();
  return text as TypeText;
}
