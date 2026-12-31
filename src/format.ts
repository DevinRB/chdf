// Human-legible console printers, table preview, and offset-preserving ClickHouse SQL pretty-printer.
// Pure TypeScript with zero runtime or `node:*` imports (browser-safe, L10).

import type { Advisory, CausalCertificate, ChDtype, Duration, NodePath, ResultColumn, ResultMeta } from "../spec/contracts.ts";
import { civilDate, instantISO } from "./dtype.ts";
import { fail } from "./errors.ts";
import type { Grain, Node } from "./expr.ts";
import type { PlanNode } from "./plan.ts";
import type { Col } from "./sql.ts";
import type { RType } from "./types.ts";

/** Node `util.inspect.custom` symbol without importing `node:util` (L10). */
export const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/** Deno custom inspector symbol without importing Deno globals (L10). */
export const DENO_INSPECT = Symbol.for("Deno.customInspect");

/** Jupyter rich MIME bundle display symbol (L10). */
export const JUPYTER_DISPLAY = Symbol.for("Jupyter.display");

/** @internal Symbol hook on `Fr.prototype` so `formatFrameSummary` reads proof/order without circular imports. */
export const FRAME_META = Symbol("chdf.frameMeta");

const HTML_ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escape HTML special characters for safe Jupyter / notebook HTML rendering. */
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => HTML_ESC[c]!);

/** Build a Jupyter MIME display bundle (`text/plain` and escaped `text/html`). */
export function jupyterBundle(
  plain: string,
  html?: string,
): { readonly "text/plain": string; readonly "text/html": string } {
  return {
    "text/plain": plain,
    "text/html": html ?? `<pre><code>${escapeHtml(plain)}</code></pre>`,
  };
}

/** Attach non-enumerable Node inspect, Deno inspect, and Jupyter display hooks onto an object (L10). */
export function attachInspectHooks(
  target: object,
  plain: () => string,
  html?: () => string,
): void {
  const display = (): { readonly "text/plain": string; readonly "text/html": string } => {
    const p = plain();
    return html ? { "text/plain": p, "text/html": html() } : jupyterBundle(p);
  };
  Object.defineProperty(target, INSPECT, { value: plain, writable: true, configurable: true });
  Object.defineProperty(target, DENO_INSPECT, { value: plain, writable: true, configurable: true });
  Object.defineProperty(target, JUPYTER_DISPLAY, { value: display, writable: true, configurable: true });
}

// ---- Human-readable counts & byte sizes -------------------------------------

const COUNT_UNITS = ["", "K", "M", "B", "T", "P"] as const;
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

const trimZero = (s: string): string => (s.endsWith(".0") ? s.slice(0, -2) : s);

/** Format a row/item count compactly (`30.2M`, `11.2B`, `164.8K`, `5`). */
export function formatHumanCount(n: number | bigint): string {
  if (typeof n === "number" && !Number.isFinite(n)) return String(n);
  const neg = typeof n === "bigint" ? n < 0n : n < 0;
  const abs = typeof n === "bigint" ? (neg ? -n : n) : Math.abs(n);
  const sign = neg ? "-" : "";
  if (typeof abs === "bigint" ? abs < 1000n : abs < 1000) return `${sign}${abs}`;
  let val = Number(abs);
  let idx = 0;
  while (val >= 1000 && idx < COUNT_UNITS.length - 1) {
    val /= 1000;
    idx++;
  }
  if (val >= 999.95 && idx < COUNT_UNITS.length - 1) {
    val /= 1000;
    idx++;
  }
  return `${sign}${trimZero(val.toFixed(1))}${COUNT_UNITS[idx]!}`;
}

/** Format a byte count compactly (`211 MB`, `1.8 KB`, `0 B`). */
export function formatHumanBytes(b: number | bigint): string {
  if (typeof b === "number" && !Number.isFinite(b)) return String(b);
  const neg = typeof b === "bigint" ? b < 0n : b < 0;
  const abs = typeof b === "bigint" ? (neg ? -b : b) : Math.abs(b);
  const sign = neg ? "-" : "";
  if (typeof abs === "bigint" ? abs < 1024n : abs < 1024) {
    return `${sign}${typeof abs === "bigint" ? abs.toString() : Math.round(abs)} B`;
  }
  let val = Number(abs);
  let idx = 0;
  while (val >= 1024 && idx < BYTE_UNITS.length - 1) {
    val /= 1024;
    idx++;
  }
  if (val >= 100) {
    const rounded = Math.round(val);
    if (rounded >= 1024 && idx < BYTE_UNITS.length - 1) {
      return `${sign}${trimZero((val / 1024).toFixed(1))} ${BYTE_UNITS[idx + 1]!}`;
    }
    return `${sign}${rounded} ${BYTE_UNITS[idx]!}`;
  }
  return `${sign}${trimZero(val.toFixed(1))} ${BYTE_UNITS[idx]!}`;
}

// ---- Lexer-aware ClickHouse SQL pretty-printer with offset mapping ----------

type TokKind = "word" | "string" | "ident" | "param" | "comment" | "lineComment" | "lparen" | "rparen" | "lbracket" | "rbracket" | "comma" | "punct";

interface Tok {
  readonly kind: TokKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly upper: string;
}

const isIdentStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isIdentCont = (c: number): boolean => isIdentStart(c) || (c >= 48 && c <= 57) || c === 36;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isWs = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;

function scanQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      i++;
      if (sql[i] === quote) {
        i++;
        continue;
      }
      return i;
    }
    i++;
  }
  return sql.length;
}

/** Scan a ClickHouse `{name:Type}` parameter placeholder, respecting quotes and nested braces/parens. */
function scanParam(sql: string, start: number): number {
  let i = start + 1;
  if (i >= sql.length || !isIdentStart(sql.charCodeAt(i))) return -1;
  while (i < sql.length && isIdentCont(sql.charCodeAt(i))) i++;
  if (sql[i] !== ":") return -1;
  i++;
  let depth = 1;
  while (i < sql.length && depth > 0) {
    const ch = sql[i]!;
    if (ch === "'" || ch === "`" || ch === '"') {
      i = scanQuoted(sql, i, ch);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return i;
}

function tokenizeSql(sql: string): Tok[] {
  const out: Tok[] = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql.charCodeAt(i);
    if (isWs(c)) {
      i++;
      while (i < n && isWs(sql.charCodeAt(i))) i++;
      continue;
    }
    const ch = sql[i]!;
    if (ch === "-" && sql[i + 1] === "-") {
      let j = i + 2;
      while (j < n && sql[j] !== "\n" && sql[j] !== "\r") j++;
      out.push({ kind: "lineComment", start: i, end: j, text: sql.slice(i, j), upper: "" });
      i = j;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") { depth++; j += 2; }
        else if (sql[j] === "*" && sql[j + 1] === "/") { depth--; j += 2; }
        else j++;
      }
      out.push({ kind: "comment", start: i, end: j, text: sql.slice(i, j), upper: "" });
      i = j;
      continue;
    }
    if (ch === "'") {
      const end = scanQuoted(sql, i, "'");
      out.push({ kind: "string", start: i, end, text: sql.slice(i, end), upper: "" });
      i = end;
      continue;
    }
    if (ch === "`" || ch === '"') {
      const end = scanQuoted(sql, i, ch);
      out.push({ kind: "ident", start: i, end, text: sql.slice(i, end), upper: "" });
      i = end;
      continue;
    }
    if (ch === "{") {
      const end = scanParam(sql, i);
      if (end > i) {
        out.push({ kind: "param", start: i, end, text: sql.slice(i, end), upper: "" });
        i = end;
        continue;
      }
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdentCont(sql.charCodeAt(j))) j++;
      const text = sql.slice(i, j);
      out.push({ kind: "word", start: i, end: j, text, upper: text.toUpperCase() });
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && (isDigit(sql.charCodeAt(j)) || sql[j] === "_" || (sql[j] === "." && isDigit(sql.charCodeAt(j + 1) || 0)))) j++;
      if ((sql[j] === "e" || sql[j] === "E") && (isDigit(sql.charCodeAt(j + 1) || 0) || ((sql[j + 1] === "+" || sql[j + 1] === "-") && isDigit(sql.charCodeAt(j + 2) || 0)))) {
        j += sql[j + 1] === "+" || sql[j + 1] === "-" ? 2 : 1;
        while (j < n && isDigit(sql.charCodeAt(j))) j++;
      } else if ((sql[i + 1] === "x" || sql[i + 1] === "X") && ch === "0") {
        j = i + 2;
        while (j < n && /[0-9a-fA-F_]/.test(sql[j]!)) j++;
      }
      const text = sql.slice(i, j);
      out.push({ kind: "word", start: i, end: j, text, upper: text });
      i = j;
      continue;
    }
    if (ch === "(") { out.push({ kind: "lparen", start: i, end: i + 1, text: "(", upper: "" }); i++; continue; }
    if (ch === ")") { out.push({ kind: "rparen", start: i, end: i + 1, text: ")", upper: "" }); i++; continue; }
    if (ch === "[") { out.push({ kind: "lbracket", start: i, end: i + 1, text: "[", upper: "" }); i++; continue; }
    if (ch === "]") { out.push({ kind: "rbracket", start: i, end: i + 1, text: "]", upper: "" }); i++; continue; }
    if (ch === ",") { out.push({ kind: "comma", start: i, end: i + 1, text: ",", upper: "" }); i++; continue; }
    const two = sql.slice(i, i + 2);
    if (two === "->" || two === "!=" || two === "<>" || two === "<=" || two === ">=" || two === "||" || two === "::" || two === "==") {
      out.push({ kind: "punct", start: i, end: i + 2, text: two, upper: "" });
      i += 2;
      continue;
    }
    out.push({ kind: "punct", start: i, end: i + 1, text: ch, upper: "" });
    i++;
  }
  return out;
}

const JOIN_MOD_RE = /^(?:GLOBAL|LOCAL|ALL|ANY|ASOF|LEFT|RIGHT|INNER|FULL|OUTER|CROSS|SEMI|ANTI|PASTE|ARRAY)$/;
const SPACE_BEFORE_PAREN_RE = /^(?:IN|NOT|AND|OR|XOR|WHERE|PREWHERE|HAVING|ON|AS|FROM|JOIN|USING|OVER|CASE|WHEN|THEN|ELSE|VALUES|SELECT|DISTINCT|UNION|ALL|ANY|SOME|EXISTS|BETWEEN|IS|LIKE|ILIKE|BY|WITH|SET|QUALIFY|EXCEPT)$/;
const SELECT_STOP_RE = /^(?:FROM|PREWHERE|WHERE|HAVING|LIMIT|OFFSET|SETTINGS|UNION|EXCEPT|INTERSECT|FORMAT|INTO|QUALIFY)$/;

/** True if `EXCEPT` at `k` is ClickHouse's `* EXCEPT (...)` column modifier rather than a set-difference operator. */
function isStarExcept(tokens: readonly Tok[], k: number): boolean {
  return tokens[k]?.kind === "word" && tokens[k]!.upper === "EXCEPT" && tokens[k + 1]?.kind === "lparen" && !isSubqueryOpen(tokens, k + 1);
}

/** If `tokens[i]` begins a `[MOD ...] JOIN` sequence, return the index of `JOIN`, else -1. */
function joinEndIndex(tokens: readonly Tok[], i: number): number {
  let k = i;
  while (k < tokens.length && tokens[k]!.kind === "word" && JOIN_MOD_RE.test(tokens[k]!.upper)) k++;
  return k < tokens.length && tokens[k]!.kind === "word" && tokens[k]!.upper === "JOIN" ? k : -1;
}

function isClauseStop(tokens: readonly Tok[], k: number): boolean {
  const t = tokens[k];
  if (!t || t.kind === "rparen" || t.text === ";") return true;
  if (t.kind !== "word") return false;
  if (SELECT_STOP_RE.test(t.upper)) return !(t.upper === "EXCEPT" && isStarExcept(tokens, k));
  if ((t.upper === "GROUP" || t.upper === "ORDER") && tokens[k + 1]?.upper === "BY") return true;
  return joinEndIndex(tokens, k) >= 0;
}

/** True if `(` at `i` opens a subquery (`(SELECT ...`, `(WITH ...`, or `((SELECT ...`). */
function isSubqueryOpen(tokens: readonly Tok[], i: number): boolean {
  let k = i + 1;
  while (k < tokens.length && tokens[k]!.kind === "lparen") k++;
  const next = tokens[k];
  return next?.kind === "word" && (next.upper === "SELECT" || next.upper === "WITH");
}

/** Decide whether a `SELECT` list should split its items onto 2-space indented lines (>2 items, >88 chars, or subquery). */
function shouldBreakSelect(tokens: readonly Tok[], selectIdx: number): boolean {
  let k = selectIdx + 1;
  if (tokens[k]?.upper === "DISTINCT" || tokens[k]?.upper === "ALL") k++;
  let depth = 0;
  let items = 1;
  let len = 7;
  while (k < tokens.length) {
    const t = tokens[k]!;
    if (depth === 0 && isClauseStop(tokens, k)) break;
    if (t.kind === "lparen") {
      if (isSubqueryOpen(tokens, k)) return true;
      depth++;
    } else if (t.kind === "lbracket") {
      depth++;
    } else if (t.kind === "rparen" || t.kind === "rbracket") {
      depth--;
    } else if (depth === 0 && t.kind === "comma") {
      items++;
      if (items > 2) return true;
    }
    len += t.text.length + 1;
    if (len > 88) return true;
    k++;
  }
  return items > 2 || len > 88;
}

/** Decide whether a `GROUP BY` / `ORDER BY` list should break onto 2-space indented lines. */
function shouldBreakList(tokens: readonly Tok[], idx: number, maxLen = 88, multiMaxLen = 78): boolean {
  let k = idx + 2;
  if (k >= tokens.length || isClauseStop(tokens, k)) return false;
  let prev = tokens[idx + 1]!;
  let depth = 0;
  let items = 1;
  let len = tokens[idx]!.text.length + 1 + prev.text.length;
  while (k < tokens.length) {
    const t = tokens[k]!;
    if (depth === 0 && isClauseStop(tokens, k)) break;
    len += (needsSpace(prev, t) ? 1 : 0) + t.text.length;
    prev = t;
    if (t.kind === "lparen") {
      if (isSubqueryOpen(tokens, k)) return true;
      depth++;
    } else if (t.kind === "lbracket") {
      depth++;
    } else if (t.kind === "rparen" || t.kind === "rbracket") {
      if (depth > 0) depth--;
    } else if (depth === 0 && t.kind === "comma") {
      items++;
      if (items >= 3) return true;
    }
    if (len > maxLen || (items > 1 && len > multiMaxLen)) return true;
    k++;
  }
  return items >= 3 || (items > 1 ? len > multiMaxLen : len > maxLen);
}

/** True if a `WHERE`/`HAVING` clause is a single long `(... AND ...)` wrapped in outer parens with top-level `AND` (and no `OR`). */
function shouldBreakWrappedAnd(tokens: readonly Tok[], idx: number, maxLen = 78): boolean {
  let k = idx + 1;
  if (tokens[k]?.kind !== "lparen" || isSubqueryOpen(tokens, k)) return false;
  let prev = tokens[idx]!;
  let len = prev.text.length;
  let depth = 0;
  let hasAnd = false;
  let inBetween = false;
  let closedAt = -1;
  while (k < tokens.length) {
    const t = tokens[k]!;
    if (depth === 0 && closedAt >= 0) {
      return isClauseStop(tokens, k) ? hasAnd && len > maxLen : false;
    }
    len += (needsSpace(prev, t) ? 1 : 0) + t.text.length;
    prev = t;
    if (t.kind === "lparen" || t.kind === "lbracket") {
      depth++;
    } else if (t.kind === "rparen" || t.kind === "rbracket") {
      if (depth > 0) depth--;
      if (depth === 0) closedAt = k;
    } else if (depth === 1 && t.kind === "word") {
      if (t.upper === "BETWEEN") inBetween = true;
      else if (t.upper === "AND") {
        if (inBetween) inBetween = false;
        else hasAnd = true;
      } else if (t.upper === "OR") {
        return false;
      }
    }
    k++;
  }
  return closedAt >= 0 && hasAnd && len > maxLen;
}

function needsSpace(prev: Tok, curr: Tok): boolean {
  if (curr.kind === "comma" || curr.kind === "rparen" || curr.kind === "rbracket" || curr.text === ";" || curr.text === "." || curr.text === "::") {
    return false;
  }
  if (prev.kind === "lparen" || prev.kind === "lbracket" || prev.text === "." || prev.text === "::") {
    return false;
  }
  if (curr.kind === "lparen") {
    if (prev.kind === "rparen") return false; // parametric aggregates like quantile(0.5)(x)
    if (prev.kind === "word") return SPACE_BEFORE_PAREN_RE.test(prev.upper);
    return prev.kind !== "ident";
  }
  if (curr.kind === "lbracket") {
    if (prev.kind === "rparen") return false; // arrayMap(...)[1]
    if ((prev.kind === "word" || prev.kind === "ident") && prev.end === curr.start) return false;
    return true;
  }
  if ((prev.text === "-" || prev.text === "+") && prev.end === curr.start) {
    return false; // unary sign (-1, -x) preserved when originally adjacent
  }
  return true;
}

interface SqlScope {
  readonly indent: number;
  readonly isSubquery: boolean;
  parenDepth: number;
  clause: string;
  breakList: boolean;
  whereAndDepth: number;
  inBetween: boolean;
  hasContent: boolean;
}

/**
 * Pretty-print ClickHouse SQL while remapping every `{ start, end }` offset span
 * from original SQL indices into formatted SQL indices (`0 <= start <= end <= formatted.length`).
 */
export function formatSqlWithMap<M extends { readonly start: number; readonly end: number }>(
  sql: string,
  map?: readonly M[],
  indentStep = 2,
): { readonly sql: string; readonly map: readonly M[] } {
  const tokens = tokenizeSql(sql);
  const parts: string[] = [];
  let outLen = 0;
  const outStarts = new Int32Array(tokens.length);
  const outEnds = new Int32Array(tokens.length);

  const push = (text: string): void => {
    if (text.length) {
      parts.push(text);
      outLen += text.length;
    }
  };
  const nl = (indent: number): void => push(`\n${" ".repeat(indent)}`);

  const scopes: SqlScope[] = [{
    indent: 0,
    isSubquery: false,
    parenDepth: 0,
    clause: "INIT",
    breakList: false,
    whereAndDepth: 0,
    inBetween: false,
    hasContent: false,
  }];

  let prevTok: Tok | undefined;
  let pendingIndent = -1;

  const emitTok = (idx: number, mode: "normal" | "newline" | "space" | "tight", indent = 0): void => {
    const tok = tokens[idx]!;
    if (mode === "newline") {
      if (outLen > 0) nl(indent);
    } else if (pendingIndent >= 0) {
      if (outLen > 0) nl(pendingIndent);
    } else if (mode === "space") {
      if (outLen > 0) push(" ");
    } else if (mode === "normal" && prevTok && needsSpace(prevTok, tok)) {
      push(" ");
    }
    pendingIndent = -1;
    outStarts[idx] = outLen;
    push(tok.text);
    outEnds[idx] = outLen;
    prevTok = tok;
    scopes[scopes.length - 1]!.hasContent = true;
    if (tok.kind === "lineComment") pendingIndent = scopes[scopes.length - 1]!.indent;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const scope = scopes[scopes.length - 1]!;

    // Parentheses & subquery scopes
    if (tok.kind === "lparen") {
      if (isSubqueryOpen(tokens, i)) {
        emitTok(i, "normal");
        const childIndent = scope.indent + indentStep;
        scopes.push({
          indent: childIndent,
          isSubquery: true,
          parenDepth: 0,
          clause: "INIT",
          breakList: false,
          whereAndDepth: 0,
          inBetween: false,
          hasContent: false,
        });
        pendingIndent = childIndent;
        continue;
      }
      scope.parenDepth++;
      emitTok(i, "normal");
      continue;
    }

    if (tok.kind === "rparen") {
      if (scope.parenDepth > 0) {
        scope.parenDepth--;
        emitTok(i, "tight");
      } else if (scope.isSubquery && scopes.length > 1) {
        scopes.pop();
        const parent = scopes[scopes.length - 1]!;
        pendingIndent = -1;
        emitTok(i, "newline", parent.indent);
      } else {
        emitTok(i, "tight");
      }
      continue;
    }

    if (tok.kind === "lbracket") {
      scope.parenDepth++;
      emitTok(i, "normal");
      continue;
    }

    if (tok.kind === "rbracket") {
      if (scope.parenDepth > 0) scope.parenDepth--;
      emitTok(i, "tight");
      continue;
    }

    // Top-level structure within current scope (parenDepth === 0)
    if (scope.parenDepth === 0) {
      if (tok.kind === "comma") {
        emitTok(i, "tight");
        if ((scope.clause === "SELECT" || scope.clause === "GROUP" || scope.clause === "ORDER") && scope.breakList) {
          pendingIndent = scope.indent + indentStep;
        } else if (scope.clause === "WITH") {
          pendingIndent = scope.indent;
        }
        continue;
      }

      if (tok.kind === "word") {
        const u = tok.upper;

        if (u === "WITH") {
          scope.clause = "WITH";
          scope.inBetween = false;
          emitTok(i, scope.hasContent ? "newline" : "normal", scope.indent);
          continue;
        }

        if (u === "SELECT") {
          scope.clause = "SELECT";
          scope.inBetween = false;
          scope.breakList = shouldBreakSelect(tokens, i);
          emitTok(i, scope.hasContent ? "newline" : "normal", scope.indent);
          if (tokens[i + 1]?.kind === "word" && (tokens[i + 1]!.upper === "DISTINCT" || tokens[i + 1]!.upper === "ALL")) {
            i++;
            emitTok(i, "space");
          }
          if (scope.breakList && i + 1 < tokens.length && !isClauseStop(tokens, i + 1)) {
            pendingIndent = scope.indent + indentStep;
          }
          continue;
        }

        if (u === "UNION" || u === "INTERSECT" || (u === "EXCEPT" && !isStarExcept(tokens, i))) {
          scope.clause = "OTHER";
          scope.inBetween = false;
          emitTok(i, "newline", scope.indent);
          if (tokens[i + 1]?.kind === "word" && (tokens[i + 1]!.upper === "ALL" || tokens[i + 1]!.upper === "DISTINCT")) {
            i++;
            emitTok(i, "space");
          }
          pendingIndent = scope.indent;
          continue;
        }

        if (u === "FROM" || u === "PREWHERE" || u === "WHERE" || u === "HAVING" || u === "LIMIT" || u === "OFFSET" || u === "SETTINGS" || u === "QUALIFY") {
          scope.clause = u === "PREWHERE" ? "WHERE" : u;
          scope.inBetween = false;
          scope.whereAndDepth = (scope.clause === "WHERE" || scope.clause === "HAVING") && shouldBreakWrappedAnd(tokens, i) ? 1 : 0;
          emitTok(i, "newline", scope.indent);
          continue;
        }

        if (u === "FORMAT" && scope.clause !== "INIT" && scope.clause !== "SELECT") {
          scope.clause = "FORMAT";
          scope.inBetween = false;
          emitTok(i, "newline", scope.indent);
          continue;
        }

        if ((u === "GROUP" || u === "ORDER") && tokens[i + 1]?.kind === "word" && tokens[i + 1]!.upper === "BY") {
          scope.clause = u;
          scope.inBetween = false;
          scope.breakList = shouldBreakList(tokens, i);
          emitTok(i, "newline", scope.indent);
          i++;
          emitTok(i, "space");
          if (scope.breakList && i + 1 < tokens.length && !isClauseStop(tokens, i + 1)) {
            pendingIndent = scope.indent + indentStep;
          }
          continue;
        }

        const jEnd = joinEndIndex(tokens, i);
        if (jEnd >= 0) {
          scope.clause = "JOIN";
          scope.inBetween = false;
          emitTok(i, "newline", scope.indent);
          while (i < jEnd) {
            i++;
            emitTok(i, "space");
          }
          continue;
        }
      }
    }

    if (
      tok.kind === "word" &&
      (scope.clause === "WHERE" || scope.clause === "HAVING") &&
      scope.parenDepth === scope.whereAndDepth
    ) {
      if (tok.upper === "BETWEEN") {
        scope.inBetween = true;
      } else if (tok.upper === "AND") {
        if (scope.inBetween) {
          scope.inBetween = false;
        } else {
          emitTok(i, "newline", scope.indent + indentStep);
          continue;
        }
      }
    }

    emitTok(i, "normal");
  }

  const formatted = parts.join("");
  if (!map || map.length === 0) return { sql: formatted, map: [] };

  if (tokens.length === 0) {
    return { sql: formatted, map: map.map((m) => ({ ...m, start: 0, end: 0 })) };
  }

  const startMap = new Int32Array(sql.length + 1);
  const endMap = new Int32Array(sql.length + 1);
  const firstStart = tokens[0]!.start;
  for (let p = 0; p < firstStart; p++) {
    startMap[p] = outStarts[0]!;
    endMap[p] = 0;
  }
  endMap[firstStart] = 0;

  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k]!;
    const os = outStarts[k]!;
    const oe = outEnds[k]!;
    for (let p = tok.start; p < tok.end; p++) {
      startMap[p] = os + (p - tok.start);
      endMap[p + 1] = os + (p - tok.start) + 1;
    }
    const nextStart = k + 1 < tokens.length ? tokens[k + 1]!.start : sql.length;
    const nextOutStart = k + 1 < tokens.length ? outStarts[k + 1]! : outLen;
    for (let p = tok.end; p < nextStart; p++) {
      startMap[p] = nextOutStart;
      endMap[p + 1] = oe;
    }
  }
  startMap[sql.length] = outLen;
  endMap[sql.length] = outLen;

  const clampOrig = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(sql.length, Math.trunc(v))) : 0);
  const remapped = map.map((m) => {
    const rawStart = clampOrig(m.start);
    const rawEnd = Math.max(rawStart, clampOrig(m.end));
    const s = startMap[rawStart]!;
    const e = rawStart === rawEnd ? s : Math.min(outLen, Math.max(s, endMap[rawEnd]!));
    return { ...m, start: s, end: e };
  });

  return { sql: formatted, map: remapped };
}

export interface FormatSqlOptions {
  readonly indent?: number;
  readonly inlineParams?: boolean;
  readonly params?: readonly { readonly name: string; readonly type: string; readonly value: unknown }[];
}

const escapeSqlDisplayString = (s: string): string =>
  `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

const NUMERIC_LITERAL_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function formatSqlDisplayValue(type: string, value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  const inner = type.replace(/^Nullable\((.*)\)$/, "$1").replace(/^LowCardinality\((.*)\)$/, "$1");
  if (Array.isArray(value)) {
    const itemType = inner.startsWith("Array(") && inner.endsWith(")") ? inner.slice(6, -1) : "String";
    return `[${value.map((v) => formatSqlDisplayValue(itemType, v)).join(", ")}]`;
  }
  if (inner === "Bool" || typeof value === "boolean") {
    return value === true || value === "true" || value === "1" ? "true" : "false";
  }
  if (/^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Decimal)/.test(inner)) {
    const text = String(value);
    if (NUMERIC_LITERAL_RE.test(text)) return text;
    if (text === "NaN" || text === "Infinity" || text === "-Infinity" || text === "inf" || text === "-inf") return text;
    return escapeSqlDisplayString(text);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    try {
      if (inner === "Date" || inner === "Date32") return escapeSqlDisplayString(civilDate(BigInt(value)).text);
      const dt64 = /^DateTime64\((\d)/.exec(inner);
      if (dt64) return escapeSqlDisplayString(instantISO(BigInt(value), Number(dt64[1])));
      if (inner.startsWith("DateTime")) return escapeSqlDisplayString(instantISO(BigInt(value), 0));
    } catch { /* fall through to escaped string */ }
  }
  return escapeSqlDisplayString(String(value));
}

function inlineSqlParams(
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[],
): string {
  if (params.length === 0) return sql;
  const byName = new Map(params.map((p) => [p.name, p]));
  const tokens = tokenizeSql(sql);
  let out = "";
  let cursor = 0;
  for (const tok of tokens) {
    if (tok.kind !== "param") continue;
    const colon = tok.text.indexOf(":");
    if (colon <= 1) continue;
    const name = tok.text.slice(1, colon);
    const param = byName.get(name);
    if (!param) continue;
    out += sql.slice(cursor, tok.start);
    out += formatSqlDisplayValue(param.type, param.value);
    cursor = tok.end;
  }
  return cursor === 0 ? sql : out + sql.slice(cursor);
}

/** Pretty-print ClickHouse SQL onto clean, indented lines. Display-only `inlineParams` never mutates wire SQL (L8). */
export function formatSql(sql: string, options?: FormatSqlOptions): string {
  if (typeof sql !== "string") fail("E-TYPE", "formatSql() expects a SQL string.");
  const indent = options?.indent ?? 2;
  if (typeof indent !== "number" || !Number.isInteger(indent) || indent < 0 || indent > 16) {
    fail("E-TYPE", `formatSql() indent must be an integer between 0 and 16, got ${String(indent)}.`);
  }
  const formatted = formatSqlWithMap(sql, undefined, indent).sql;
  if (options?.inlineParams === true && options.params?.length) {
    return inlineSqlParams(formatted, options.params);
  }
  return formatted;
}

// ---- Cell & Table formatting ------------------------------------------------

const sanitizeInline = (s: string): string => s.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");

function formatBytesCell(bytes: Uint8Array): string {
  const shown = Math.min(bytes.length, 16);
  let hex = "0x";
  for (let i = 0; i < shown; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return bytes.length > 16 ? `${hex}… (${bytes.length} B)` : hex;
}

function formatNestedCell(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return formatCell(value);
}

/** Format any ClickHouse cell value cleanly for human display. */
export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return sanitizeInline(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (Object.is(value, -0)) return "-0";
    return String(value);
  }
  if (value instanceof Uint8Array) return formatBytesCell(value);
  if (Array.isArray(value)) return `[${value.map(formatNestedCell).join(", ")}]`;
  if (value instanceof Map) {
    return `{${[...value.entries()].map(([k, v]) => `${formatNestedCell(k)}: ${formatNestedCell(v)}`).join(", ")}}`;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("toISOString" in obj && typeof obj["toISOString"] === "function") {
      return sanitizeInline((obj as { toISOString(): string }).toISOString());
    }
    if (obj.toString !== Object.prototype.toString && typeof obj.toString === "function") {
      return sanitizeInline(String(obj));
    }
    return `{${Object.entries(obj).map(([k, v]) => `${k}: ${formatNestedCell(v)}`).join(", ")}}`;
  }
  return sanitizeInline(String(value));
}

export interface TablePreviewOptions {
  readonly maxRows?: number;
  readonly showTypes?: boolean;
  readonly maxColWidth?: number;
}

export interface PreviewableTable {
  readonly numRows: number;
  readonly columns: readonly ResultColumn[];
  readonly meta: ResultMeta;
  col(name: never): { get(row: number): unknown };
}

function isRightAligned(dtype: ChDtype): boolean {
  let cur = dtype;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") cur = cur.inner;
  return cur.kind === "int" || cur.kind === "float" || cur.kind === "decimal";
}

const truncateCell = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`);

function parseEnumVariantCount(text: string, openParen: number): { readonly count: number; readonly closeParen: number } | undefined {
  const n = text.length;
  let j = openParen + 1;
  let count = 0;
  const skipWs = (): void => { while (j < n && isWs(text.charCodeAt(j))) j++; };

  while (j < n) {
    skipWs();
    if (j >= n || text[j] !== "'") return undefined;
    const strEnd = scanQuoted(text, j, "'");
    if (strEnd >= n) return undefined;
    j = strEnd;
    skipWs();
    if (j < n && text[j] === "=") {
      j++;
      skipWs();
      if (j < n && (text[j] === "-" || text[j] === "+")) j++;
      const numStart = j;
      while (j < n && isDigit(text.charCodeAt(j))) j++;
      if (j === numStart) return undefined;
      skipWs();
    }
    count++;
    if (j < n && text[j] === ",") {
      j++;
      continue;
    }
    if (j < n && text[j] === ")") {
      return { count, closeParen: j };
    }
    return undefined;
  }
  return undefined;
}

/**
 * Compact verbose closed `Enum8('a' = 1, ...)` / `Enum16(...)` definitions into `Enum8(N)` / `Enum16(N)`
 * while preserving outer wrappers such as `Nullable(...)`, `LowCardinality(...)`, `Array(...)`, and `Map(...)`.
 */
export function compactTypeLabel(typeText: string): string {
  if (!typeText.includes("Enum")) return typeText;
  let out = "";
  let i = 0;
  const n = typeText.length;
  while (i < n) {
    const ch = typeText[i]!;
    if (ch === "'" || ch === "`" || ch === '"') {
      const end = scanQuoted(typeText, i, ch);
      out += typeText.slice(i, end);
      i = end;
      continue;
    }
    if (
      ch === "E" &&
      (i === 0 || !isIdentCont(typeText.charCodeAt(i - 1))) &&
      typeText.startsWith("Enum", i)
    ) {
      let headEnd = i + 4;
      if (typeText.startsWith("16", headEnd)) headEnd += 2;
      else if (typeText[headEnd] === "8") headEnd += 1;
      if (typeText[headEnd] === "(") {
        const parsed = parseEnumVariantCount(typeText, headEnd);
        if (parsed !== undefined) {
          out += `${typeText.slice(i, headEnd)}(${parsed.count})`;
          i = parsed.closeParen + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function formatElapsed(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2).replace(/\.?0+$/, "")} s`;
  return `${ms >= 100 ? Math.round(ms) : trimZero(ms.toFixed(1))} ms`;
}

/** Render a human-readable columnar table preview with warning banner, ClickHouse types, aligned columns, and summary footer. */
export function formatTablePreview(table: PreviewableTable, options?: TablePreviewOptions): string {
  const maxRows = Math.max(0, options?.maxRows ?? 10);
  const showTypes = options?.showTypes !== false;
  const maxColWidth = Math.max(4, options?.maxColWidth ?? 48);
  const lines: string[] = [];

  if (table.meta.complete === false) {
    lines.push(`WARNING: INCOMPLETE RESULT — truncated at ${table.numRows} row${table.numRows === 1 ? "" : "s"} (more rows exist; reason: limit).`);
  } else if (table.meta.complete === "unknown") {
    const modes = table.meta.incomplete?.reason === "overflow" ? table.meta.incomplete.modes.join(", ") : "unknown";
    lines.push(`WARNING: COMPLETENESS UNKNOWN — server overflow mode(s) [${modes}] may have truncated this result.`);
  }

  const colCount = table.columns.length;
  const shown = Math.min(table.numRows, maxRows);

  if (colCount > 0) {
    const headers = table.columns.map((c) => truncateCell(c.name, maxColWidth));
    const types = showTypes ? table.columns.map((c) => truncateCell(compactTypeLabel(c.typeText), maxColWidth)) : [];
    const right = table.columns.map((c) => isRightAligned(c.dtype));
    const cols = table.columns.map((c) => table.col(c.name as never));
    const body: string[][] = Array.from({ length: shown }, (_, r) =>
      cols.map((c) => truncateCell(formatCell(c.get(r)), maxColWidth)),
    );
    const widths = headers.map((h, ci) => {
      let w = Math.max(1, h.length, showTypes ? types[ci]!.length : 0);
      for (let r = 0; r < shown; r++) w = Math.max(w, body[r]![ci]!.length);
      return w;
    });
    const renderRow = (cells: readonly string[]): string =>
      cells.map((cell, ci) => (right[ci] ? cell.padStart(widths[ci]!) : cell.padEnd(widths[ci]!))).join(" │ ");

    lines.push(renderRow(headers));
    if (showTypes) lines.push(renderRow(types));
    lines.push(widths.map((w) => "─".repeat(w)).join("─┼─"));
    for (const row of body) lines.push(renderRow(row));
  }

  if (table.numRows === 0) {
    lines.push("(0 rows)");
  } else if (table.numRows > shown) {
    const more = table.numRows - shown;
    lines.push(`… +${more} more row${more === 1 ? "" : "s"}`);
  }

  const footer: string[] = [
    `${table.numRows} row${table.numRows === 1 ? "" : "s"} × ${colCount} col${colCount === 1 ? "" : "s"}`,
    table.meta.complete === true ? "complete" : table.meta.complete === false ? "incomplete (limit)" : "completeness unknown",
  ];
  if (table.meta.cache && table.meta.cache !== "none") footer.push(`cache: ${table.meta.cache}`);
  const stats = table.meta.stats;
  if (stats?.elapsedMs !== undefined) footer.push(formatElapsed(stats.elapsedMs));
  if (stats?.rowsRead !== undefined && stats?.bytesRead !== undefined) {
    footer.push(`${formatHumanCount(stats.rowsRead)} rows read (${formatHumanBytes(stats.bytesRead)})`);
  } else if (stats?.rowsRead !== undefined) {
    footer.push(`${formatHumanCount(stats.rowsRead)} rows read`);
  } else if (stats?.bytesRead !== undefined) {
    footer.push(`${formatHumanBytes(stats.bytesRead)} read`);
  }
  lines.push(footer.join(" · "));

  return lines.join("\n");
}

export interface TableMarkdownOptions {
  readonly maxRows?: number;
}

const escapeMarkdownCell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** Format a `PreviewableTable` as a GitHub-Flavored Markdown table (L10). */
export function formatTableMarkdown(table: PreviewableTable, options?: TableMarkdownOptions): string {
  if (table.columns.length === 0) return "";
  const limit = options?.maxRows !== undefined ? Math.max(0, options.maxRows) : table.numRows;
  const cols = table.columns.map((c) => table.col(c.name as never));
  const lines: string[] = [
    `| ${table.columns.map((c) => escapeMarkdownCell(sanitizeInline(c.name))).join(" | ")} |`,
    `| ${table.columns.map(() => "---").join(" | ")} |`,
  ];
  const shown = Math.min(limit, table.numRows);
  for (let r = 0; r < shown; r++) {
    lines.push(`| ${cols.map((col) => escapeMarkdownCell(formatCell(col.get(r)))).join(" | ")} |`);
  }
  if (table.numRows > shown) {
    const rest = table.numRows - shown;
    lines.push("", `_… and ${rest} more row${rest === 1 ? "" : "s"} (${table.numRows} total)._`);
  }
  return lines.join("\n");
}

/** Format a `PreviewableTable` as an escaped HTML table suitable for Jupyter notebooks (L10). */
export function formatTableHtml(table: PreviewableTable, options?: TablePreviewOptions): string {
  const maxRows = Math.max(0, options?.maxRows ?? 20);
  const showTypes = options?.showTypes !== false;
  const maxColWidth = Math.max(4, options?.maxColWidth ?? 48);
  const colCount = table.columns.length;
  const shown = Math.min(table.numRows, maxRows);
  const parts: string[] = [];

  if (table.meta.complete === false) {
    parts.push(`<div class="chdf-warning">INCOMPLETE RESULT — truncated at ${table.numRows} row${table.numRows === 1 ? "" : "s"} (reason: limit).</div>`);
  } else if (table.meta.complete === "unknown") {
    const modes = table.meta.incomplete?.reason === "overflow" ? table.meta.incomplete.modes.join(", ") : "unknown";
    parts.push(`<div class="chdf-warning">COMPLETENESS UNKNOWN — overflow mode(s) [${escapeHtml(modes)}].</div>`);
  }

  parts.push('<table class="chdf-table">');
  if (colCount > 0) {
    const right = table.columns.map((c) => isRightAligned(c.dtype));
    const cols = table.columns.map((c) => table.col(c.name as never));
    parts.push("<thead><tr>");
    for (let ci = 0; ci < colCount; ci++) {
      const c = table.columns[ci]!;
      const align = right[ci] ? ' style="text-align:right"' : "";
      const typeHtml = showTypes ? `<br><small>${escapeHtml(truncateCell(compactTypeLabel(c.typeText), maxColWidth))}</small>` : "";
      parts.push(`<th${align}>${escapeHtml(truncateCell(c.name, maxColWidth))}${typeHtml}</th>`);
    }
    parts.push("</tr></thead><tbody>");
    if (table.numRows === 0) {
      parts.push(`<tr><td colspan="${colCount}"><em>(0 rows)</em></td></tr>`);
    } else {
      for (let r = 0; r < shown; r++) {
        parts.push("<tr>");
        for (let ci = 0; ci < colCount; ci++) {
          const align = right[ci] ? ' style="text-align:right"' : "";
          parts.push(`<td${align}>${escapeHtml(truncateCell(formatCell(cols[ci]!.get(r)), maxColWidth))}</td>`);
        }
        parts.push("</tr>");
      }
      if (table.numRows > shown) {
        const more = table.numRows - shown;
        parts.push(`<tr><td colspan="${colCount}"><em>… +${more} more row${more === 1 ? "" : "s"}</em></td></tr>`);
      }
    }
    parts.push("</tbody>");
  }
  const status = table.meta.complete === true ? "complete" : table.meta.complete === false ? "incomplete (limit)" : "completeness unknown";
  const footer = `${table.numRows} row${table.numRows === 1 ? "" : "s"} × ${colCount} col${colCount === 1 ? "" : "s"} · ${status}`;
  parts.push(`<caption>${escapeHtml(footer)}</caption></table>`);
  return parts.join("");
}

// ---- Frame, Expr & Compiled summaries ---------------------------------------

function formatRType(rt: RType): string {
  if (!rt.text) return rt.kind === "any" ? "Any" : rt.kind === "opaque" ? "Opaque" : rt.kind;
  const text = compactTypeLabel(rt.text);
  return rt.nullable && !text.startsWith("Nullable(") ? `Nullable(${text})` : text;
}

function formatDurationShort(d: Duration): string {
  if (d.kind === "calendar") return d.months % 12 === 0 ? `${d.months / 12}y` : d.months % 3 === 0 ? `${d.months / 3}q` : `${d.months}mo`;
  const ns = BigInt(d.ns);
  const units: readonly [bigint, string][] = [
    [604_800_000_000_000n, "w"], [86_400_000_000_000n, "d"], [3_600_000_000_000n, "h"],
    [60_000_000_000n, "m"], [1_000_000_000n, "s"], [1_000_000n, "ms"], [1_000n, "us"],
  ];
  for (const [unit, suffix] of units) if (ns % unit === 0n) return `${ns / unit}${suffix}`;
  return `${ns}ns`;
}

function planSteps(root: PlanNode): string[] {
  const steps: string[] = [];
  let cur: PlanNode | undefined = root;
  while (cur) {
    switch (cur.kind) {
      case "scan":
        if (cur.sample) steps.push(`sample(${cur.sample.k}${cur.sample.offset !== undefined ? `, offset: ${cur.sample.offset}` : ""})`);
        steps.push(`${cur.database}.${cur.table}`);
        cur = undefined;
        break;
      case "view": steps.push(`view(${cur.database}.${cur.name})`); cur = undefined; break;
      case "inline": steps.push(`inline(${cur.columns.length} cols)`); cur = undefined; break;
      case "rawQuery": steps.push("query(...)"); cur = undefined; break;
      case "filter": steps.push("filter"); cur = cur.source; break;
      case "project": {
        const names = cur.exprs.map(([n]) => n);
        const label = names.length <= 3 ? names.join(", ") : `${names.length} cols`;
        steps.push(`${cur.mode}(${label})`);
        cur = cur.source;
        break;
      }
      case "drop": steps.push(`drop(${cur.names.length <= 3 ? cur.names.join(", ") : `${cur.names.length} cols`})`); cur = cur.source; break;
      case "rename": steps.push(`rename(${cur.pairs.length})`); cur = cur.source; break;
      case "aggregate":
        steps.push("agg");
        if (cur.modifier === "rollup") steps.push("withRollup");
        else if (cur.modifier === "cube") steps.push("withCube");
        if (cur.bucket) steps.push(`resample(${formatDurationShort(cur.bucket.every)})`);
        else if (cur.keys.length > 0) steps.push(`groupBy(${cur.keys.map(([n]) => n).join(", ")})`);
        cur = cur.source;
        break;
      case "distinct": steps.push("distinct"); cur = cur.source; break;
      case "sort": steps.push("sortBy"); cur = cur.source; break;
      case "limit": steps.push(`limit(${cur.n}${cur.offset ? `, offset: ${cur.offset}` : ""})`); cur = cur.source; break;
      case "limitBy": steps.push(`limitBy(${cur.n}, by: ${cur.by.join(", ")})`); cur = cur.source; break;
      case "join":
        steps.push(cur.how === "cross" ? "crossJoin()" : cur.how === "left" || cur.how === "full" || cur.how === "semi" || cur.how === "anti" ? `${cur.how}Join(${cur.on.join(", ")})` : `join(${cur.how}${cur.on.length ? `, ${cur.on.join(", ")})` : ""})`);
        cur = cur.left;
        break;
      case "asofJoin": steps.push(`asofJoin(${cur.time[0]})`); cur = cur.left; break;
      case "union": steps.push(`${cur.byName ? "unionByName" : "union"}(${cur.inputs.length})`); cur = cur.inputs[0]; break;
      case "latestBy": steps.push("latestBy"); cur = cur.source; break;
      case "explode": steps.push(cur.outer ? `explode(${cur.column}, outer)` : `explode(${cur.column})`); cur = cur.source; break;
      case "unpivot": steps.push(`unpivot(${cur.columns.length <= 3 ? cur.columns.join(", ") : `${cur.columns.length} cols`})`); cur = cur.source; break;
      case "annotate": steps.push("withRoles"); cur = cur.source; break;
      case "expect": steps.push(`expect(${cur.laws.length})`); cur = cur.source; break;
      default: {
        const _exhaustive: never = cur;
        void _exhaustive;
        cur = undefined;
        break;
      }
    }
  }
  steps.reverse();
  if (steps.length > 10) {
    return [...steps.slice(0, 2), `… (+${steps.length - 8} steps)`, ...steps.slice(-6)];
  }
  return steps;
}

export interface FrameLike {
  readonly node: PlanNode;
  readonly cols: readonly Col[];
  readonly [FRAME_META]?: () => { readonly totalOrder: boolean; readonly attached: boolean };
}

/** Render a compact human summary of a lazy `Frame` (schema count, order, pipeline chain, and ClickHouse column types). */
export function formatFrameSummary(frame: FrameLike): string {
  const meta = frame[FRAME_META]?.();
  const tags: string[] = [
    frame.cols.length ? `${frame.cols.length} col${frame.cols.length === 1 ? "" : "s"}` : "dynamic schema",
  ];
  if (meta !== undefined) tags.push(meta.totalOrder ? "total order" : "arbitrary order");
  if (meta?.attached) tags.push("attached");

  const lines: string[] = [
    `Frame (${tags.join(" · ")})`,
    `  ${planSteps(frame.node).join(" -> ")}`,
  ];

  if (frame.cols.length > 0) {
    const shown = frame.cols.slice(0, 8).map((c) => `${c.name}: ${formatRType(c.rt)}`);
    if (frame.cols.length > 8) shown.push(`… (+${frame.cols.length - 8} more)`);
    lines.push(`  cols: ${shown.join(", ")}`);
  }
  return lines.join("\n");
}

export interface ExprLike {
  readonly node: Node;
  readonly grain: Grain;
  readonly rt: RType;
}

/** Render a compact human summary of an `Expr` / `Agg` (`Expr<UInt32 | row>`, `Expr<Nullable(Float64) | agg>`). */
export function formatExprSummary(expr: ExprLike): string {
  return `Expr<${formatRType(expr.rt)} | ${expr.grain}>`;
}

export interface CompiledLike {
  readonly sql: string;
  readonly params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[];
  readonly unbound?: readonly { readonly name: string; readonly type: string; readonly required: boolean }[];
}

function formatParamVal(type: string, value: unknown): string {
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const inner = type.replace(/^Nullable\((.*)\)$/, "$1");
    try {
      if (inner === "Date" || inner === "Date32") return JSON.stringify(civilDate(BigInt(value)).text);
      const dt64 = /^DateTime64\((\d)/.exec(inner);
      if (dt64) return JSON.stringify(instantISO(BigInt(value), Number(dt64[1])));
      if (inner.startsWith("DateTime")) return JSON.stringify(instantISO(BigInt(value), 0));
    } catch { /* fall back to raw canonical value */ }
  }
  const text = typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? JSON.stringify(value)
      : formatCell(value);
  return truncateCell(text, 120);
}

/** Render a compiled query with pretty-printed SQL and a compact `Params:` section when bound parameters exist. */
export function formatCompiledSummary(compiled: CompiledLike): string {
  const lines: string[] = [formatSql(compiled.sql)];
  if (compiled.params.length > 0) {
    lines.push("Params:");
    for (const p of compiled.params) {
      lines.push(`  ${p.name} (${compactTypeLabel(p.type)}) = ${formatParamVal(p.type, p.value)}`);
    }
  }
  if (compiled.unbound && compiled.unbound.length > 0) {
    lines.push(`Unbound: ${compiled.unbound.map((u) => `${u.name} (${compactTypeLabel(u.type)}${u.required ? "" : ", optional"})`).join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * Attach non-enumerable `format(options?)`, `toString()`, Node/Deno inspect, and Jupyter display
 * hooks onto a `CompiledQuery` object while keeping enumerable shape and JSON output unchanged.
 */
export function attachCompiledDisplay(out: CompiledLike): void {
  Object.defineProperty(out, "format", {
    value(options?: { readonly indent?: number; readonly inlineParams?: boolean }): string {
      if (arguments.length > 1) fail("E-TYPE", `CompiledQuery.format takes at most 1 argument, and was given ${arguments.length}.`, { suggestion: "Pass at most 1 argument to CompiledQuery.format." });
      if (options !== undefined) {
        if (options === null || typeof options !== "object" || Array.isArray(options)) {
          fail("E-TYPE", "CompiledQuery.format() expects an options object.");
        }
        for (const k of Object.keys(options)) {
          if (k !== "indent" && k !== "inlineParams") {
            fail("E-TYPE", `CompiledQuery.format() takes no option ${JSON.stringify(k)}: it takes indent, inlineParams.`);
          }
        }
        if (options.inlineParams !== undefined && typeof options.inlineParams !== "boolean") {
          fail("E-TYPE", "CompiledQuery.format({ inlineParams }) expects a boolean.");
        }
      }
      return formatSql(out.sql, {
        ...(options?.indent !== undefined ? { indent: options.indent } : {}),
        ...(options?.inlineParams !== undefined ? { inlineParams: options.inlineParams } : {}),
        params: out.params,
      });
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(out, "toString", {
    value(): string {
      if (arguments.length > 0) fail("E-TYPE", `CompiledQuery.toString takes no argument, and was given ${arguments.length}.`, { suggestion: "Call CompiledQuery.toString with no arguments." });
      return out.sql;
    },
    writable: true,
    configurable: true,
  });
  attachInspectHooks(out, () => formatCompiledSummary(out));
}

// ---- Discovery, estimate, and column console summaries ----------------------

export interface ColumnPreviewLike {
  readonly info: ResultColumn;
  readonly length: number;
  readonly nullCount: number;
  get(row: number): unknown;
}

/** Render a compact preview of a single result `Column` without dumping raw TypedArray buffers. */
export function formatColumnPreview(col: ColumnPreviewLike, maxItems = 8): string {
  const shown = Math.min(col.length, maxItems);
  const items: string[] = [];
  for (let i = 0; i < shown; i++) items.push(truncateCell(formatCell(col.get(i)), 32));
  if (col.length > shown) items.push(`… +${col.length - shown}`);
  const nullNote = col.nullCount > 0 ? `, ${col.nullCount} null${col.nullCount === 1 ? "" : "s"}` : "";
  return `Column<${col.info.name}: ${compactTypeLabel(col.info.typeText)}> (${col.length} row${col.length === 1 ? "" : "s"}${nullNote}) [${items.join(", ")}]`;
}

export interface EstimateLike {
  readonly rows: bigint;
  readonly marks: bigint;
  readonly parts: number;
  readonly unknown: readonly string[];
}

/** Render a compact summary of `frame.estimate()`. */
export function formatEstimate(est: EstimateLike): string {
  const base = `Estimate: ~${formatHumanCount(est.rows)} rows · ${formatHumanCount(est.marks)} marks · ${est.parts} part${est.parts === 1 ? "" : "s"}`;
  return est.unknown.length ? `${base} (unestimated: ${est.unknown.join(", ")})` : base;
}

export interface ValueListLike {
  readonly column: string;
  readonly values: readonly { readonly value: unknown; readonly label?: string; readonly count?: bigint }[];
  readonly complete: boolean | "unknown";
  readonly meta: ResultMeta;
}

/** Render a compact table for `frame.values(col)`. */
export function formatValueList(list: ValueListLike, maxRows = 15): string {
  const shown = list.values.slice(0, maxRows);
  const hasCount = shown.some((v) => v.count !== undefined);
  const hasLabel = shown.some((v) => v.label !== undefined);
  const head = ["value", ...(hasLabel ? ["label"] : []), ...(hasCount ? ["count"] : [])];
  const body = shown.map((v) => [
    truncateCell(formatCell(v.value), 48),
    ...(hasLabel ? [truncateCell(v.label ?? "", 40)] : []),
    ...(hasCount ? [v.count !== undefined ? v.count.toLocaleString("en-US") : ""] : []),
  ]);
  const widths = head.map((h, ci) => Math.max(h.length, ...body.map((r) => r[ci]!.length)));
  const renderRow = (cells: readonly string[]): string =>
    cells.map((c, ci) => (hasCount && ci === head.length - 1 ? c.padStart(widths[ci]!) : c.padEnd(widths[ci]!))).join(" │ ").trimEnd();
  const lines: string[] = [
    `Values(${list.column})`,
    ...(body.length ? [renderRow(head), widths.map((w) => "─".repeat(w)).join("─┼─"), ...body.map(renderRow)] : ["(0 values)"]),
  ];
  if (list.values.length > shown.length) lines.push(`… +${list.values.length - shown.length} more`);
  const status = list.complete === true ? "complete" : list.complete === false ? "incomplete" : "completeness unknown";
  const footer = [`${list.values.length} value${list.values.length === 1 ? "" : "s"}`, status];
  if (list.meta.cache && list.meta.cache !== "none") footer.push(`cache: ${list.meta.cache}`);
  lines.push(footer.join(" · "));
  return lines.join("\n");
}

export interface ProfileLike {
  readonly rows: bigint;
  readonly columns: readonly {
    readonly column: string;
    readonly typeText: string;
    readonly nulls: bigint;
    readonly nans?: bigint;
    readonly distinct: { readonly count: bigint; readonly exact: boolean };
    readonly min?: string;
    readonly max?: string;
    readonly mean?: number;
    readonly top: readonly { readonly value: string | null; readonly count?: string }[];
  }[];
  readonly complete: boolean | "unknown";
  readonly meta: ResultMeta;
}

/** Render a compact summary table for `frame.describe()`. */
export function formatProfile(profile: ProfileLike): string {
  const head = ["column", "type", "nulls", "distinct", "range / mean", "top"];
  const body = profile.columns.map((c) => {
    const nullStr = c.nans ? `${formatHumanCount(c.nulls)} (${formatHumanCount(c.nans)} NaN)` : formatHumanCount(c.nulls);
    const distStr = `${c.distinct.exact ? "" : "~"}${formatHumanCount(c.distinct.count)}`;
    const rangeParts: string[] = [];
    if (c.min !== undefined && c.max !== undefined) rangeParts.push(`${truncateCell(c.min, 16)}..${truncateCell(c.max, 16)}`);
    if (c.mean !== undefined && Number.isFinite(c.mean)) rangeParts.push(`μ=${Number(c.mean.toPrecision(4))}`);
    const topStr = c.top
      .slice(0, 3)
      .map((t) => `${truncateCell(t.value ?? "NULL", 18)}${t.count !== undefined ? ` (${formatHumanCount(BigInt(t.count))})` : ""}`)
      .join(", ");
    return [truncateCell(c.column, 32), truncateCell(compactTypeLabel(c.typeText), 24), nullStr, distStr, rangeParts.join(" "), topStr];
  });
  const widths = head.map((h, ci) => Math.max(h.length, ...body.map((r) => r[ci]!.length)));
  const renderRow = (cells: readonly string[]): string =>
    cells.map((c, ci) => (ci === 2 || ci === 3 ? c.padStart(widths[ci]!) : c.padEnd(widths[ci]!))).join(" │ ").trimEnd();
  const status = profile.complete === true ? "complete" : profile.complete === false ? "sampled" : "completeness unknown";
  const footer = [`${formatHumanCount(profile.rows)} rows × ${profile.columns.length} col${profile.columns.length === 1 ? "" : "s"}`, status];
  if (profile.meta.cache && profile.meta.cache !== "none") footer.push(`cache: ${profile.meta.cache}`);
  return [
    renderRow(head),
    widths.map((w) => "─".repeat(w)).join("─┼─"),
    ...body.map(renderRow),
    footer.join(" · "),
  ].join("\n");
}

// ---- Advisories and causal certificate console summaries --------------------

/** True when a `NodePath` passes through a composite multi-branch leg (`join`, `asofJoin`, `union`, or subquery). */
export function hasBranchStep(path: NodePath): boolean {
  for (const seg of path) {
    if (seg === "left" || seg === "right" || seg === "inputs" || seg === "plan") return true;
  }
  return false;
}

/** Freeze `path` for advisory attribution when it points inside a multi-branch leg; omit on linear single-branch plans (decision 0226). */
export function branchPathOf(path: NodePath | undefined): NodePath | undefined {
  if (!path || !hasBranchStep(path)) return undefined;
  const trimmed = path[0] === "root" ? path.slice(1) : path;
  return trimmed.length ? Object.freeze([...trimmed]) : undefined;
}

/** Format a `NodePath` compactly for human-readable advisory summaries (`left`, `left.right`, `inputs[1].source`, `predicates[0].plan`). */
export function formatBranchPath(path: NodePath): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out ? `.${seg}` : seg;
  }
  return out;
}

/**
 * Deduplicate identical advisories in place (decision 0226):
 * - Removes duplicate `(code, message, suggestion, path)` entries at the same location.
 * - Removes duplicate `(code, message, suggestion, structuralOriginId)` entries emitted by the same structural subplan
 *   reused across multiple branches (e.g. self-joins, `union`, `withTotals()`, or reused subqueries), preserving distinct
 *   branch warnings with their `path` attribution.
 */
export function dedupeAdvisories(list: Advisory[], origins?: WeakMap<Advisory, string>): void {
  const seenByPath = new Set<string>();
  const seenByOrigin = new Set<string>();
  let w = 0;
  for (let i = 0; i < list.length; i++) {
    const adv = list[i]!;
    const base = `${adv.code}\0${adv.message}\0${adv.suggestion ?? ""}`;
    const pathKey = adv.path?.length ? adv.path.join(".") : "";
    const pk = `${base}\0${pathKey}`;
    if (seenByPath.has(pk)) continue;
    const origin = origins?.get(adv);
    if (origin !== undefined) {
      const ok = `${base}\0${origin}`;
      if (seenByOrigin.has(ok)) continue;
      seenByOrigin.add(ok);
    }
    seenByPath.add(pk);
    list[w++] = adv;
  }
  list.length = w;
}

/** Render a human-readable summary of `frame.advise()` (decisions 0191, 0226). */
export function formatAdvisories(advisories: readonly Advisory[]): string {
  if (advisories.length === 0) return "No advisories.";
  const lines: string[] = [`Advisories (${advisories.length}):`];
  for (const adv of advisories) {
    const loc: string[] = [];
    if (adv.path?.length) loc.push(formatBranchPath(adv.path));
    if (adv.verb !== undefined) loc.push(`verb ${adv.verb}`);
    lines.push(`  [${adv.code}]${loc.length ? ` (${loc.join(", ")})` : ""} ${adv.message}`);
    if (adv.suggestion) lines.push(`    suggestion: ${adv.suggestion}`);
  }
  return lines.join("\n");
}

/** Render a human-readable summary of `frame.checkCausal()` including inferred-`eventTime` hints (decision 0191). */
export function formatCausalCertificate(
  cert: Omit<CausalCertificate, "text">,
  inferredEventTimes: readonly string[] = [],
): string {
  const lines: string[] = [];
  if (cert.ok) {
    lines.push(`Causal: OK (granularity: ${cert.granularity})`);
  } else {
    const parts: string[] = [];
    if (cert.violations.length > 0) parts.push(`${cert.violations.length} violation${cert.violations.length === 1 ? "" : "s"}`);
    if (cert.opaque.length > 0) parts.push(`${cert.opaque.length} opaque node${cert.opaque.length === 1 ? "" : "s"}`);
    lines.push(`Causal: FAILED (granularity: ${cert.granularity}${parts.length ? `; ${parts.join(", ")}` : ""})`);
  }
  if (cert.violations.length > 0) {
    lines.push("Violations:");
    for (const v of cert.violations) lines.push(`  - [verb ${v.verb}] ${v.reason}`);
  }
  if (cert.opaque.length > 0) {
    lines.push(`Opaque (${cert.opaque.length}):`);
    for (const p of cert.opaque) lines.push(`  - ${p.length ? p.join(".") : "<root>"}`);
  }
  if (cert.assumptions.length > 0) {
    lines.push("Assumptions:");
    for (const a of cert.assumptions) lines.push(`  - ${a}`);
  }
  for (const col of inferredEventTimes) {
    const q = JSON.stringify(col);
    lines.push(`Hint: eventTime ${q} is inferred only (not annotated) and is ignored by checkCausal() (§8.5); declare .withRoles({ eventTime: ${q} }) or pass { asOf: ${q} } to enforce causality checks.`);
  }
  return lines.join("\n");
}
