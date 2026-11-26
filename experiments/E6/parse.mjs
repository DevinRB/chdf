// Constraints out of a table definition, for a server with no system.constraints.
//
//   extractConstraints(createQuery)  the CONSTRAINT clauses of a CREATE statement as the server prints it:
//                                    [{ name, type: "CHECK" | "ASSUME", expression }]
//   recognise(expression)            one of the four shapes of spec §4.2 as a small tree, or null
//   print(shape)                     the tree as SQL again
//
// Both refuse what they do not understand. `extractConstraints` throws on text that is not a
// statement it can read to the end; `recognise` returns null, and the expression is kept as text.
// Neither guesses.
//
// Experiment code: not in src/, not tuned, not a dependency of anything.

const KEYWORDS = new Set(["AND", "OR", "NOT", "IN", "BETWEEN", "IS", "NULL", "LIKE", "ILIKE", "GLOBAL", "AS", "CASE", "WHEN", "THEN", "ELSE", "END", "TRUE", "FALSE", "DIV", "MOD", "INTERVAL", "SELECT"]);
const OPERATORS = ["<=>", "<=", ">=", "!=", "<>", "==", "::", "||", "->"];
const ESCAPES = { n: "\n", t: "\t", r: "\r", 0: "\0", b: "\b", f: "\f", a: "\x07", v: "\v", e: "\x1b" };

/**
 * SQL text as tokens: { kind: "word" | "quoted" | "string" | "number" | "punct", text, value, from, to }.
 * `text` is the source slice; `value` is the decoded name or string.
 * Throws on an unterminated quote, a comment or a character it does not know.
 */
export function tokens(sql) {
  const out = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const from = i;
    if (c === "'" || c === "`" || c === '"') {
      let value = "";
      i++;
      for (;;) {
        if (i >= sql.length) throw new Error(`unterminated ${c} at ${from}`);
        const d = sql[i];
        if (d === "\\") {
          const e = sql[i + 1];
          if (e === undefined) throw new Error(`unterminated ${c} at ${from}`);
          if (e === "x") {
            const hex = sql.slice(i + 2, i + 4);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error(`bad \\x escape at ${i}`);
            value += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            value += ESCAPES[e] ?? e;
            i += 2;
          }
        } else if (d === c) {
          if (sql[i + 1] === c) {
            value += c;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          value += d;
          i++;
        }
      }
      out.push({ kind: c === "'" ? "string" : "quoted", text: sql.slice(from, i), value, from, to: i });
      continue;
    }
    if ((c === "-" && sql[i + 1] === "-") || (c === "/" && sql[i + 1] === "*")) throw new Error(`comment at ${from}`);
    const number = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(i));
    if (number && !/[A-Za-z_]/.test(sql[i + number[0].length] ?? "")) {
      i += number[0].length;
      out.push({ kind: "number", text: number[0], value: number[0], from, to: i });
      continue;
    }
    const word = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(sql.slice(i));
    if (word) {
      i += word[0].length;
      out.push({ kind: "word", text: word[0], value: word[0], from, to: i });
      continue;
    }
    if (number) throw new Error(`number runs into a name at ${from}`);
    const op = OPERATORS.find((o) => sql.startsWith(o, i));
    if (op) i += op.length;
    else if ("()[]{},.;=<>+-*/%?:!@^|&~".includes(c)) i++;
    else throw new Error(`unexpected character ${JSON.stringify(c)} at ${from}`);
    out.push({ kind: "punct", text: sql.slice(from, i), value: sql.slice(from, i), from, to: i });
  }
  return out;
}

const isWord = (t, word) => t?.kind === "word" && t.text.toUpperCase() === word;
const isPunct = (t, text) => t?.kind === "punct" && t.text === text;
const OPEN = { "(": ")", "[": "]", "{": "}" };

/** The index of the bracket that closes the one at `at`. Throws when there is none. */
function closing(list, at) {
  const stack = [];
  for (let i = at; i < list.length; i++) {
    const t = list[i];
    if (t.kind !== "punct") continue;
    if (OPEN[t.text]) stack.push(OPEN[t.text]);
    else if (t.text === ")" || t.text === "]" || t.text === "}") {
      if (stack.pop() !== t.text) throw new Error(`unbalanced ${t.text} at ${t.from}`);
      if (stack.length === 0) return i;
    }
  }
  throw new Error(`unclosed ${list[at].text} at ${list[at].from}`);
}

/**
 * The constraints of a `CREATE TABLE` statement as system.tables.create_table_query or SHOW CREATE TABLE print it.
 * A statement with no column list (or a list with no CONSTRAINT clause) has none. Anything that is not
 * a CREATE or ATTACH statement, or a CONSTRAINT clause that is not `CONSTRAINT name CHECK|ASSUME expression`, throws.
 */
export function extractConstraints(createQuery) {
  const list = tokens(createQuery);
  if (!(isWord(list[0], "CREATE") || isWord(list[0], "ATTACH"))) throw new Error("not a CREATE statement");
  // Every bracket in the statement must close, whatever follows the column list.
  for (let i = 0; i < list.length; i++) if (list[i].kind === "punct" && OPEN[list[i].text]) i = closing(list, i);
  // The column list is the first bracket, and it comes before the first AS, ENGINE or SELECT:
  // `CREATE VIEW v AS (SELECT …)` and `CREATE TABLE t AS other` have none.
  let open = -1;
  for (let i = 1; i < list.length; i++) {
    if (isPunct(list[i], "(")) {
      open = i;
      break;
    }
    if (isWord(list[i], "AS") || isWord(list[i], "ENGINE") || isWord(list[i], "SELECT")) break;
  }
  if (open < 0) return [];
  const close = closing(list, open);
  const found = [];
  let start = open + 1;
  for (let i = open + 1; i <= close; i++) {
    const t = list[i];
    if (i < close && t.kind === "punct" && OPEN[t.text]) {
      i = closing(list, i);
      continue;
    }
    if (i === close || isPunct(t, ",")) {
      const element = list.slice(start, i);
      start = i + 1;
      if (!isWord(element[0], "CONSTRAINT")) continue;
      const [, name, type] = element;
      if (!name || (name.kind !== "word" && name.kind !== "quoted")) throw new Error(`CONSTRAINT with no name at ${element[0].from}`);
      if (!(isWord(type, "CHECK") || isWord(type, "ASSUME"))) throw new Error(`CONSTRAINT ${name.text} is neither CHECK nor ASSUME`);
      if (element.length < 4) throw new Error(`CONSTRAINT ${name.text} has no expression`);
      found.push({ name: name.value, type: type.text.toUpperCase(), expression: createQuery.slice(element[3].from, element.at(-1).to) });
    }
  }
  return found;
}

// ---- the four shapes of spec §4.2 ----------------------------------------------
//
//   { shape: "in", column, values: [literal] }
//   { shape: "compare", column, op: "=" | "!=" | "<" | "<=" | ">" | ">=", value: literal }
//   { shape: "between", column, low: literal, high: literal }
//   { shape: "and", parts: [shape] }
//
// A literal is { type: "number", text } or { type: "string", value }. A number keeps its text:
// 18446744073709551615 and 99.9999 are not JavaScript numbers.

const COMPARE = { "=": "=", "==": "=", "!=": "!=", "<>": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">=" };
const FLIP = { "=": "=", "!=": "!=", "<": ">", "<=": ">=", ">": "<", ">=": "<=" };

/** A constraint expression as one of the four shapes, or null. Never throws on text the tokeniser can read; null on text it cannot. */
export function recognise(expression) {
  let list;
  try {
    list = tokens(expression);
  } catch {
    return null;
  }
  let at = 0;
  const peek = () => list[at];
  const column = () => {
    const t = peek();
    if (!t) return null;
    if (t.kind === "quoted" || (t.kind === "word" && !KEYWORDS.has(t.text.toUpperCase()))) {
      // a.b is a qualified or nested name, and f(…) is a call: neither is a plain column.
      if (isPunct(list[at + 1], ".") || isPunct(list[at + 1], "(")) return null;
      at++;
      return t.value;
    }
    return null;
  };
  const literal = () => {
    const t = peek();
    if (!t) return null;
    if (t.kind === "string") {
      at++;
      return { type: "string", value: t.value };
    }
    if (t.kind === "number") {
      at++;
      return { type: "number", text: t.text };
    }
    if (isPunct(t, "-") && list[at + 1]?.kind === "number" && list[at + 1].from === t.to) {
      at += 2;
      return { type: "number", text: `-${list[at - 1].text}` };
    }
    return null;
  };
  const atom = () => {
    const mark = at;
    const left = literal();
    if (left) {
      const op = COMPARE[peek()?.kind === "punct" ? peek().text : ""];
      if (op) {
        at++;
        const name = column();
        if (name !== null) return { shape: "compare", column: name, op: FLIP[op], value: left };
      }
      at = mark;
      return null;
    }
    const name = column();
    if (name === null) return null;
    const t = peek();
    if (isWord(t, "IN")) {
      at++;
      if (!isPunct(peek(), "(")) return null;
      at++;
      const values = [];
      for (;;) {
        const v = literal();
        if (!v) return null;
        values.push(v);
        if (isPunct(peek(), ",")) at++;
        else break;
      }
      if (!isPunct(peek(), ")")) return null;
      at++;
      return { shape: "in", column: name, values };
    }
    if (isWord(t, "BETWEEN")) {
      at++;
      const low = literal();
      if (!low || !isWord(peek(), "AND")) return null;
      at++;
      const high = literal();
      return high ? { shape: "between", column: name, low, high } : null;
    }
    const op = COMPARE[t?.kind === "punct" ? t.text : ""];
    if (!op) return null;
    at++;
    const value = literal();
    return value ? { shape: "compare", column: name, op, value } : null;
  };
  const operand = () => {
    if (isPunct(peek(), "(")) {
      const mark = at;
      at++;
      const inner = conjunction();
      if (inner && isPunct(peek(), ")")) {
        at++;
        return inner;
      }
      at = mark;
      return null;
    }
    return atom();
  };
  const conjunction = () => {
    const first = operand();
    if (!first) return null;
    const parts = [first];
    while (isWord(peek(), "AND")) {
      at++;
      const next = operand();
      if (!next) return null;
      parts.push(next);
    }
    return parts.length === 1 ? first : { shape: "and", parts: parts.flatMap((p) => (p.shape === "and" ? p.parts : [p])) };
  };
  const shape = conjunction();
  return shape && at === list.length ? shape : null;
}

const quoteName = (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !KEYWORDS.has(name.toUpperCase()) ? name : `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``);
const quoteLiteral = (l) => (l.type === "number" ? l.text : `'${l.value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\0/g, "\\0")}'`);

/** A shape as SQL. `recognise(print(shape))` is the shape again. */
export function print(shape) {
  switch (shape.shape) {
    case "in":
      return `${quoteName(shape.column)} IN (${shape.values.map(quoteLiteral).join(", ")})`;
    case "compare":
      return `${quoteName(shape.column)} ${shape.op} ${quoteLiteral(shape.value)}`;
    case "between":
      return `${quoteName(shape.column)} BETWEEN ${quoteLiteral(shape.low)} AND ${quoteLiteral(shape.high)}`;
    case "and":
      return shape.parts.map((p) => `(${print(p)})`).join(" AND ");
    default:
      throw new Error(`not a shape: ${JSON.stringify(shape)}`);
  }
}

// ---- the control ---------------------------------------------------------------

/** What a regular expression makes of the same text. Here to be wrong: the corpus must be able to tell. */
export function naiveExtract(createQuery) {
  const found = [];
  for (const m of createQuery.matchAll(/CONSTRAINT\s+(`[^`]*`|\S+)\s+(CHECK|ASSUME)\s+(.*?)(?=,\s*(?:CONSTRAINT|INDEX|PROJECTION)\b|\)\s*ENGINE\b|$)/gs)) found.push({ name: m[1].replace(/^`|`$/g, ""), type: m[2], expression: m[3].trim() });
  return found;
}
