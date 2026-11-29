// A recognizer for the EBNF of spec/expr.ebnf and spec/source.ebnf (ISO/IEC 14977, the parts those files use), so that the
// published grammars are run and not only read: test/expr.test.ts holds src/formula.ts to the first and test/source.test.ts
// holds src/source.ts to the second, text by text (spec §5.4, decisions 0059 and 0061).
//
// A text is a list of code points, with each interpolation one symbol of its own (INTERPOLATION). Each rule gives the set
// of places a match from a place can end at, so a choice is a union and not the first that fits: what the grammar means,
// not what a parser of it would take.

/** The symbol an interpolation is in a text this module reads: a code point no formula writes. */
export const INTERPOLATION = "\u{e000}";

type Expr =
  | { readonly kind: "choice" | "sequence"; readonly parts: readonly Expr[] }
  | { readonly kind: "optional" | "repeat"; readonly part: Expr }
  | { readonly kind: "except"; readonly part: Expr; readonly not: Expr }
  | { readonly kind: "terminal" | "special" | "rule"; readonly text: string };

/** What each special sequence of the two grammars reads, one symbol. */
const SPECIAL: Readonly<Record<string, (symbol: string) => boolean>> = {
  "an interpolated value, written ${}": (symbol) => symbol === INTERPOLATION,
  "a Unicode letter, of the category L": (symbol) => /^\p{L}$/u.test(symbol),
  "a decimal digit, 0 to 9": (symbol) => /^[0-9]$/.test(symbol),
  "a space, a tab, a line feed or a carriage return": (symbol) => /^[ \t\n\r]$/.test(symbol),
  "any character but an interpolation": (symbol) => symbol !== INTERPOLATION,
  "a character that is white space": (symbol) => /^\s$/u.test(symbol),
  "any character": () => true,
};

/** The rules of a grammar, by name, from its text. */
export function grammar(text: string, file = "spec/expr.ebnf"): ReadonlyMap<string, Expr> {
  const source = text.replace(/\(\*[^]*?\*\)/g, " ");
  let i = 0;
  const skip = (): void => {
    while (/\s/.test(source[i] ?? "")) i++;
  };
  const expect = (c: string): void => {
    skip();
    if (source[i] !== c) throw new Error(`${file}: ${c} expected at ${i}: ${source.slice(i, i + 30)}`);
    i++;
  };
  const choice = (): Expr => {
    const parts = [sequence()];
    for (skip(); source[i] === "|"; skip()) i++, parts.push(sequence());
    return parts.length === 1 ? parts[0]! : { kind: "choice", parts };
  };
  const sequence = (): Expr => {
    const parts = [term()];
    for (skip(); source[i] === ","; skip()) i++, parts.push(term());
    return parts.length === 1 ? parts[0]! : { kind: "sequence", parts };
  };
  const term = (): Expr => {
    const part = factor();
    skip();
    if (source[i] !== "-") return part;
    i++;
    return { kind: "except", part, not: factor() };
  };
  const factor = (): Expr => {
    skip();
    const c = source[i]!;
    if (c === '"' || c === "'") {
      const end = source.indexOf(c, i + 1);
      const text = source.slice(i + 1, end);
      i = end + 1;
      return { kind: "terminal", text };
    }
    if (c === "?") {
      const end = source.indexOf("?", i + 1);
      const text = source.slice(i + 1, end).trim();
      if (!SPECIAL[text]) throw new Error(`${file}: no reading for the special sequence ? ${text} ?`);
      i = end + 1;
      return { kind: "special", text };
    }
    const close = { "[": "]", "{": "}", "(": ")" }[c];
    if (close) {
      i++;
      const part = choice();
      expect(close);
      return c === "[" ? { kind: "optional", part } : c === "{" ? { kind: "repeat", part } : part;
    }
    const name = /^[a-z][a-z-]*/.exec(source.slice(i))?.[0];
    if (!name) throw new Error(`${file}: a factor expected at ${i}: ${source.slice(i, i + 30)}`);
    i += name.length;
    return { kind: "rule", text: name };
  };
  const rules = new Map<string, Expr>();
  for (skip(); i < source.length; skip()) {
    const name = /^[a-z][a-z-]*/.exec(source.slice(i))![0];
    i += name.length;
    expect("=");
    rules.set(name, choice());
    expect(";");
  }
  for (const [, name] of JSON.stringify([...rules.values()]).matchAll(/"rule","text":"([a-z-]+)"/g)) {
    if (!rules.has(name!)) throw new Error(`${file}: the rule ${name} is used and not defined`);
  }
  return rules;
}

/** Whether `rules` reads all of `text` as `start`. */
export function reads(rules: ReadonlyMap<string, Expr>, start: string, text: string): boolean {
  const symbols = [...text];
  const memo = new Map<string, ReadonlySet<number>>();
  const ends = (expr: Expr, at: number): ReadonlySet<number> => {
    switch (expr.kind) {
      case "terminal": {
        const want = [...expr.text];
        return want.every((symbol, k) => symbols[at + k] === symbol) ? new Set([at + want.length]) : new Set();
      }
      case "special": return at < symbols.length && SPECIAL[expr.text]!(symbols[at]!) ? new Set([at + 1]) : new Set();
      case "rule": {
        const key = `${expr.text}@${at}`;
        let found = memo.get(key);
        if (!found) {
          memo.set(key, new Set());
          found = ends(rules.get(expr.text)!, at);
          memo.set(key, found);
        }
        return found;
      }
      case "choice": return new Set(expr.parts.flatMap((part) => [...ends(part, at)]));
      case "sequence": {
        let here: ReadonlySet<number> = new Set([at]);
        for (const part of expr.parts) here = new Set([...here].flatMap((from) => [...ends(part, from)]));
        return here;
      }
      case "optional": return new Set([at, ...ends(expr.part, at)]);
      case "repeat": {
        const seen = new Set([at]);
        for (let todo = [at]; todo.length; ) {
          const next: number[] = [];
          for (const from of todo) for (const end of ends(expr.part, from)) if (!seen.has(end)) seen.add(end), next.push(end);
          todo = next;
        }
        return seen;
      }
      case "except": {
        const not = ends(expr.not, at);
        return new Set([...ends(expr.part, at)].filter((end) => !not.has(end)));
      }
    }
  };
  return ends({ kind: "rule", text: start }, 0).has(symbols.length);
}
