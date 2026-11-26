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
