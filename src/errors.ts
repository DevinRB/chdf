// Errors carry a code and a suggestion (spec §13). Where the place that raises
// one has nothing more exact to say, the suggestion is the code's fix in
// spec/data/errors.json, the text the guide is generated from (spec §14).
//
// The core imports the fixes alone: spec/data/fixes.json is generated from
// errors.json (tools/data.ts), and the `xref` gate fails when the two differ.
// When each code is raised is the guide's to say, in `chdf/guide` (decision 0022).

import type { ErrorCode, Estimate, InsertCellError, NodePath } from "../spec/contracts.ts";
import fixes from "../spec/data/error-fixes.json" with { type: "json" };

/** The fix `errors.json` gives for an error code (advisory fixes live in `src/advisory-fixes.ts`). */
export const fixFor = (code: ErrorCode): string => fixes[code];

export interface ErrorExtra {
  readonly suggestion?: string;
  readonly expression?: string;
  readonly verb?: number;
  readonly path?: NodePath;
  readonly server?: { readonly code: number; readonly message: string; readonly queryId: string };
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly estimate?: Estimate;
  readonly issues?: readonly InsertCellError[];
  readonly cause?: unknown;
}

export const CHDF_ERROR_BRAND = Symbol.for("chdf.error");
const CHDF_ERROR_DETAIL = Symbol.for("chdf.error.detail");
const CHDF_ERROR_EXPLICIT_SUGGESTION = Symbol.for("chdf.error.explicitSuggestion");

export function isChdfError(value: unknown): value is ChdfError {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<symbol, unknown>)[CHDF_ERROR_BRAND] === true
  );
}

/** Return the core diagnostic message passed to `ChdfError` without the `${code}: ` prefix or trailing suggestion. */
export function errorDetail(err: ChdfError): string {
  const detail = (err as unknown as Record<symbol, unknown>)[CHDF_ERROR_DETAIL];
  if (typeof detail === "string") return detail;
  let msg = err.message;
  const prefix = `${err.code}: `;
  if (msg.startsWith(prefix)) msg = msg.slice(prefix.length);
  if (err.suggestion && msg.endsWith(` ${err.suggestion}`)) msg = msg.slice(0, -(err.suggestion.length + 1));
  return msg;
}

/** True when `err` carried an explicit site-specific suggestion rather than the generic `fixFor(code)` fallback. */
export function hasExplicitSuggestion(err: ChdfError): boolean {
  const flag = (err as unknown as Record<symbol, unknown>)[CHDF_ERROR_EXPLICIT_SUGGESTION];
  if (typeof flag === "boolean") return flag;
  return err.suggestion !== fixFor(err.code);
}

export class ChdfError extends Error {
  readonly code: ErrorCode;
  readonly suggestion: string;
  readonly expression?: string;
  readonly verb?: number;
  readonly path?: NodePath;
  readonly server?: { readonly code: number; readonly message: string; readonly queryId: string };
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly estimate?: Estimate;
  readonly issues?: readonly InsertCellError[];

  static {
    Object.defineProperty(ChdfError.prototype, CHDF_ERROR_BRAND, { value: true });
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return this === ChdfError ? isChdfError(value) : Function.prototype[Symbol.hasInstance].call(this, value);
  }

  constructor(code: ErrorCode, message: string, extra: ErrorExtra = {}) {
    const suggestion = extra.suggestion ?? fixFor(code);
    super(`${code}: ${message} ${suggestion}`, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "ChdfError";
    this.code = code;
    this.suggestion = suggestion;
    Object.defineProperty(this, CHDF_ERROR_DETAIL, { value: message });
    Object.defineProperty(this, CHDF_ERROR_EXPLICIT_SUGGESTION, { value: extra.suggestion !== undefined });
    if (extra.expression !== undefined) this.expression = extra.expression;
    if (extra.verb !== undefined) this.verb = extra.verb;
    if (extra.path !== undefined) this.path = extra.path;
    if (extra.server !== undefined) this.server = Object.freeze({ ...extra.server });
    if (extra.httpStatus !== undefined) this.httpStatus = extra.httpStatus;
    if (extra.retryable !== undefined) this.retryable = extra.retryable;
    if (extra.estimate !== undefined) this.estimate = extra.estimate;
    if (extra.issues !== undefined) this.issues = Object.freeze(extra.issues.map((i) => Object.freeze({ ...i })));
  }
}

export function fail(code: ErrorCode, message: string, extra?: ErrorExtra): never {
  throw new ChdfError(code, message, extra);
}

/** The contracts describe more than is built. What is not built yet says so, by name. */
export function notYet(what: string, meanwhile?: string): never {
  throw new ChdfError("E-CAPABILITY", `${what} is specified but not implemented yet.`, {
    suggestion: meanwhile ?? "See the open work packages: https://github.com/DevinRB/chdf/issues",
  });
}

/** Attach verb index and/or NodePath onto a ChdfError if not already populated (innermost wins). */
export function attachErrorLocation(err: unknown, verb?: number, path?: NodePath): void {
  if (!isChdfError(err)) return;
  const target = err as { verb?: number; path?: NodePath };
  if (target.verb === undefined && verb !== undefined) target.verb = verb;
  if (target.path === undefined && path !== undefined) target.path = Object.freeze([...path]);
}

/** The closest of `candidates` to `word`, for a suggestion; undefined when nothing is near. */
export function nearest(word: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(word.length / 2)) + 1;
  for (const candidate of candidates) {
    const d = distance(word.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(substitution, previous[j]! + 1, current[j - 1]! + 1);
    }
    previous = current;
  }
  return previous[b.length]!;
}
