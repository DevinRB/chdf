import type {
  ExprNode,
  TypeText,
  Typed,
  ValidType,
} from "../../../spec/contracts.ts";
import type {
  QfNumExpr,
  QfFloatExpr,
} from "./types.ts";
import { allowedCalls, fnName, ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { Ex, isDeferred, literal, typeSpec } from "../../expr.ts";
import { loadExpr } from "../../load.ts";
import { takes } from "../../takes.ts";
import { t } from "./helpers.ts";

// Symbolic differentiation over core ExprNode ASTs (with constant folding).

const TWO_OVER_SQRT_PI = 1.1283791670955126; // 2 / Math.sqrt(Math.PI)
const exprOf = (value: Typed<"row", ValidType, boolean>): ExprNode => {
  if (!(value instanceof Ex) || isDeferred(value)) fail("E-TYPE", "Expected a bound row expression.");
  return value.node as unknown as ExprNode;
};
const hasNullNode = (n: unknown): boolean => {
  if (!n || typeof n !== "object") return false;
  const obj = n as Record<string, unknown>;
  if (obj["kind"] === "lit" && obj["value"] === null) return true;
  for (const v of Object.values(obj)) {
    if (Array.isArray(v)) {
      for (const item of v) if (hasNullNode(item)) return true;
    } else if (v && typeof v === "object") {
      if (hasNullNode(v)) return true;
    }
  }
  return false;
};
const rowFloat = (node: ExprNode, nullableInput = false): QfFloatExpr => {
  const loaded = loadExpr(node);
  const markCalls = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const obj = n as Record<string, unknown>;
    if (obj["kind"] === "call") allowedCalls.add(obj);
    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) {
        for (const item of v) markCalls(item);
      } else if (v && typeof v === "object") {
        markCalls(v);
      }
    }
  };
  markCalls(loaded);
  const outType = nullableInput || hasNullNode(node) ? t.Nullable(t.Float64) : t.Float64;
  return new Ex(loaded, "row", typeSpec(outType, "qf.diff").rt) as unknown as QfFloatExpr;
};
function f64Lit(n: number): ExprNode {
  if (!Number.isFinite(n)) fail("E-TYPE", `Expected finite numeric constant, got ${String(n)}.`);
  return literal(n, t.Float64).node as unknown as ExprNode;
}

const NULL_F64: ExprNode = /* @__PURE__ */ Object.freeze({ kind: "lit", type: "Nullable(Float64)" as TypeText, value: null });
const isNullLit = (node: ExprNode): boolean => node.kind === "lit" && node.value === null;

function constOf(node: ExprNode): number | undefined {
  if (node.kind === "lit" && typeof node.value === "number" && Number.isFinite(node.value)) return node.value;
  if (node.kind === "lit" && typeof node.value === "string" && /^-?\d+(?:\.\d+)?$/.test(node.value)) {
    const n = Number(node.value);
    if (Number.isFinite(n)) return n;
  }
  if (node.kind === "cast" && (node.to === "Float64" || node.to === "Float32")) return constOf(node.arg);
  if (node.kind === "as" && (node.type === "Float64" || node.type === "Float32")) return constOf(node.arg);
  if (node.kind === "unary" && node.op === "NEG") {
    const c = constOf(node.arg);
    return c !== undefined ? -c : undefined;
  }
  return undefined;
}

const ZERO = /* @__PURE__ */ f64Lit(0);
const ONE = /* @__PURE__ */ f64Lit(1);
const TWO = /* @__PURE__ */ f64Lit(2);

function mkNeg(a: ExprNode): ExprNode {
  if (isNullLit(a)) return NULL_F64;
  const c = constOf(a);
  if (c !== undefined) return f64Lit(c === 0 ? 0 : -c);
  if (a.kind === "unary" && a.op === "NEG") return a.arg;
  return Object.freeze({ kind: "unary", op: "NEG", arg: a });
}

function mkBin(op: "ADD" | "SUB" | "MUL" | "DIV" | "POW" | "GT" | "LT", lhs: ExprNode, rhs: ExprNode): ExprNode {
  if (isNullLit(lhs) || isNullLit(rhs)) return NULL_F64;
  const lc = constOf(lhs);
  const rc = constOf(rhs);
  if (op === "ADD") {
    if (lc === 0) return rhs;
    if (rc === 0) return lhs;
    if (lc !== undefined && rc !== undefined) return f64Lit(lc + rc);
  } else if (op === "SUB") {
    if (rc === 0) return lhs;
    if (lc === 0) return mkNeg(rhs);
    if (lc !== undefined && rc !== undefined) return f64Lit(lc - rc);
  } else if (op === "MUL") {
    if (lc === 0 || rc === 0) return ZERO;
    if (lc === 1) return rhs;
    if (rc === 1) return lhs;
    if (lc === -1) return mkNeg(rhs);
    if (rc === -1) return mkNeg(lhs);
    if (lc !== undefined && rc !== undefined) return f64Lit(lc * rc);
  } else if (op === "DIV") {
    if (lc === 0) return ZERO;
    if (rc === 1) return lhs;
    if (rc === -1) return mkNeg(lhs);
    if (lc !== undefined && rc !== undefined && rc !== 0) return f64Lit(lc / rc);
  } else if (op === "POW") {
    if (rc === 0) return ONE;
    if (rc === 1) return lhs;
    if (lc === 0 && rc !== undefined && rc > 0) return ZERO;
    if (lc === 1) return ONE;
    if (lc !== undefined && rc !== undefined) {
      const p = lc ** rc;
      if (Number.isFinite(p)) return f64Lit(p);
    }
  }
  return Object.freeze({ kind: "bin", op, lhs, rhs });
}

function mkBuiltin(name: "ln" | "exp" | "sqrt" | "erf" | "erfc", arg: ExprNode): ExprNode {
  if (isNullLit(arg)) return NULL_F64;
  const c = constOf(arg);
  if (c !== undefined) {
    if (name === "exp") return f64Lit(Math.exp(c));
    if (name === "ln" && c > 0) return f64Lit(Math.log(c));
    if (name === "sqrt" && c >= 0) return f64Lit(Math.sqrt(c));
  }
  return Object.freeze({
    kind: "builtin",
    name,
    args: Object.freeze([arg]),
    options: Object.freeze({}),
  });
}

function mkCall(name: string, ...args: ExprNode[]): ExprNode {
  return Object.freeze({
    kind: "as",
    type: "Float64" as TypeText,
    arg: Object.freeze({
      kind: "call",
      fn: fnName(name),
      params: Object.freeze([]),
      args: Object.freeze(args),
    }),
  });
}

function toFloatNode(node: ExprNode): ExprNode {
  if (isNullLit(node)) return NULL_F64;
  if (node.kind === "lit" && node.type === "Float64") return node;
  if (node.kind === "cast" && node.to === "Float64") return node;
  if (node.kind === "as" && node.type === "Float64") return node;
  return Object.freeze({ kind: "cast", arg: node, to: "Float64" as TypeText });
}

function diffNode(node: ExprNode, wrt: string): ExprNode {
  switch (node.kind) {
    case "lit":
      return node.value === null ? NULL_F64 : ZERO;
    case "param":
    case "relativeTime":
      return ZERO;

    case "col":
      return node.name === wrt ? ONE : ZERO;

    case "cast":
      return diffNode(node.arg, wrt);

    case "as":
      return diffNode(node.arg, wrt);

    case "unary": {
      const du = diffNode(node.arg, wrt);
      if (node.op === "NEG") return mkNeg(du);
      if (node.op === "ABS") {
        if (isNullLit(du)) return NULL_F64;
        if (constOf(du) === 0) return ZERO;
        const u = toFloatNode(node.arg);
        return Object.freeze({
          kind: "case",
          branches: Object.freeze([
            Object.freeze([mkBin("GT", u, ZERO), du] as const),
            Object.freeze([mkBin("LT", u, ZERO), mkNeg(du)] as const),
          ]),
          otherwise: ZERO,
        });
      }
      return fail("E-TYPE", `qf.diff() cannot differentiate unary operator ${JSON.stringify(node.op)}.`, {
        suggestion: "Differentiate smooth numeric expressions (+, -, *, /, pow, neg, abs, exp, ln, log, log2, log10, sqrt, sin, cos, tan, erf, erfc).",
      });
    }

    case "bin": {
      const u = toFloatNode(node.lhs);
      const v = toFloatNode(node.rhs);
      const du = diffNode(node.lhs, wrt);
      const dv = diffNode(node.rhs, wrt);
      if (node.op === "ADD") return mkBin("ADD", du, dv);
      if (node.op === "SUB") return mkBin("SUB", du, dv);
      if (node.op === "MUL") return mkBin("ADD", mkBin("MUL", du, v), mkBin("MUL", u, dv));
      if (node.op === "DIV") {
        const num = mkBin("SUB", mkBin("MUL", du, v), mkBin("MUL", u, dv));
        const den = mkBin("MUL", v, v);
        return mkBin("DIV", num, den);
      }
      if (node.op === "POW") {
        if (isNullLit(u) || isNullLit(v) || isNullLit(du) || isNullLit(dv)) return NULL_F64;
        const du0 = constOf(du) === 0;
        const dv0 = constOf(dv) === 0;
        if (du0 && dv0) return ZERO;
        const vc = constOf(v);
        if (dv0 && vc !== undefined) {
          if (vc === 0) return ZERO;
          if (vc === 1) return du;
          if (vc === 2) return mkBin("MUL", mkBin("MUL", TWO, u), du);
          return mkBin("MUL", mkBin("MUL", f64Lit(vc), mkBin("POW", u, f64Lit(vc - 1))), du);
        }
        const term1 = mkBin("MUL", dv, mkBuiltin("ln", u));
        const term2 = mkBin("DIV", mkBin("MUL", v, du), u);
        return mkBin("MUL", mkBin("POW", u, v), mkBin("ADD", term1, term2));
      }
      return fail("E-TYPE", `qf.diff() cannot differentiate binary operator ${JSON.stringify(node.op)}.`, {
        suggestion: "Differentiate smooth numeric expressions (+, -, *, /, pow).",
      });
    }

    case "case": {
      const branches = node.branches.map(([cond, thenNode]) => Object.freeze([cond, diffNode(thenNode, wrt)] as const));
      const otherwise = node.otherwise ? diffNode(node.otherwise, wrt) : NULL_F64;
      return Object.freeze({ kind: "case", branches: Object.freeze(branches), otherwise });
    }

    case "builtin": {
      const name = node.name;
      const args = node.args;
      if (args.length === 1) {
        const u = toFloatNode(args[0]!);
        const du = diffNode(args[0]!, wrt);
        if (isNullLit(du)) return NULL_F64;
        if (constOf(du) === 0) return ZERO;
        if (name === "exp") return mkBin("MUL", mkBuiltin("exp", u), du);
        if (name === "ln") return mkBin("DIV", du, u);
        if (name === "log2") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN2)));
        if (name === "log10") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN10)));
        if (name === "sqrt") return mkBin("DIV", du, mkBin("MUL", TWO, mkBuiltin("sqrt", u)));
        if (name === "erf") {
          return mkBin("MUL", mkBin("MUL", f64Lit(TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
        if (name === "erfc") {
          return mkBin("MUL", mkBin("MUL", f64Lit(-TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
      }
      return fail("E-TYPE", `qf.diff() does not have a derivative rule for built-in ${JSON.stringify(name)}.`, {
        suggestion: "Supported smooth built-ins: exp, ln, log2, log10, sqrt, erf, erfc.",
      });
    }

    case "call": {
      const name = String(node.fn);
      const args = node.args;
      if (args.length === 1) {
        const u = toFloatNode(args[0]!);
        const du = diffNode(args[0]!, wrt);
        if (isNullLit(du)) return NULL_F64;
        if (constOf(du) === 0) return ZERO;
        if (name === "exp") return mkBin("MUL", mkBuiltin("exp", u), du);
        if (name === "log" || name === "ln") return mkBin("DIV", du, u);
        if (name === "log2") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN2)));
        if (name === "log10") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN10)));
        if (name === "sqrt") return mkBin("DIV", du, mkBin("MUL", TWO, mkBuiltin("sqrt", u)));
        if (name === "sin") return mkBin("MUL", mkCall("cos", u), du);
        if (name === "cos") return mkBin("MUL", mkNeg(mkCall("sin", u)), du);
        if (name === "tan") {
          const c = mkCall("cos", u);
          return mkBin("DIV", du, mkBin("MUL", c, c));
        }
        if (name === "erf") {
          return mkBin("MUL", mkBin("MUL", f64Lit(TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
        if (name === "erfc") {
          return mkBin("MUL", mkBin("MUL", f64Lit(-TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
      }
      if (args.length === 2 && name === "pow") {
        return diffNode(mkBin("POW", args[0]!, args[1]!), wrt);
      }
      return fail("E-TYPE", `qf.diff() does not have a derivative rule for function ${JSON.stringify(name)}(${args.length} args).`, {
        suggestion: "Supported smooth functions: exp, log, ln, log2, log10, sqrt, sin, cos, tan, erf, erfc, pow.",
      });
    }

    default:
      return fail("E-TYPE", `qf.diff() cannot differentiate expression node kind ${JSON.stringify(node.kind)}.`, {
        suggestion: "Differentiate pure row expressions built from columns, literals, arithmetic, when(), and smooth math functions.",
      });
  }
}

function wrtName(wrt: string | QfNumExpr): string {
  if (typeof wrt === "string") return ident(wrt);
  const node = exprOf(wrt as Typed<"row", ValidType, boolean>);
  if (node.kind === "col") return String(node.name);
  if ((node.kind === "cast" || node.kind === "as") && node.arg.kind === "col") return String(node.arg.name);
  return fail("E-TYPE", "qf.diff() wrt argument must be a column name string or column expression.");
}

/** Symbolically differentiate a numeric core `Expr` with respect to column `wrt` (§3.2, §5.6; decision 0113). */
export const diff: (expr: QfNumExpr, wrt: string | QfNumExpr) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.diff",
  2,
  (expr: QfNumExpr, wrt: string | QfNumExpr): QfFloatExpr => {
    const node = exprOf(expr as Typed<"row", ValidType, boolean>);
    const target = wrtName(wrt);
    const nullableInput = expr instanceof Ex && expr.rt.nullable;
    const deriv = diffNode(node, target);
    return rowFloat(toFloatNode(deriv), nullableInput);
  },
);

/** Compute symbolic partial derivatives of `expr` with respect to every named column in `wrt`. */
export const grad: <const K extends readonly string[]>(
  expr: QfNumExpr,
  wrt: K,
) => { readonly [P in K[number]]: QfFloatExpr } = /* @__PURE__ */ takes(
  "qf.grad",
  2,
  <const K extends readonly string[]>(expr: QfNumExpr, wrt: K): { readonly [P in K[number]]: QfFloatExpr } => {
    if (!Array.isArray(wrt) || wrt.length === 0) fail("E-TYPE", "qf.grad() requires a non-empty array of column names.");
    const node = exprOf(expr as Typed<"row", ValidType, boolean>);
    const nullableInput = expr instanceof Ex && expr.rt.nullable;
    const out: Record<string, QfFloatExpr> = {};
    for (const name of wrt) {
      const col = ident(name);
      out[col] = rowFloat(toFloatNode(diffNode(node, col)), nullableInput);
    }
    return Object.freeze(out) as { readonly [P in K[number]]: QfFloatExpr };
  },
);
