// Errors carry a code, and where one exists a suggestion (spec §13).

import type { ErrorCode } from "../spec/contracts.ts";

export class ChdfError extends Error {
  readonly code: ErrorCode;
  readonly suggestion?: string;
  readonly expression?: string;

  constructor(code: ErrorCode, message: string, extra: { suggestion?: string; expression?: string } = {}) {
    super(extra.suggestion ? `${code}: ${message} ${extra.suggestion}` : `${code}: ${message}`);
    this.name = "ChdfError";
    this.code = code;
    if (extra.suggestion !== undefined) this.suggestion = extra.suggestion;
    if (extra.expression !== undefined) this.expression = extra.expression;
  }
}

export function fail(code: ErrorCode, message: string, extra?: { suggestion?: string; expression?: string }): never {
  throw new ChdfError(code, message, extra);
}

/** The contracts describe more than is built. What is not built yet says so, by name. */
export function notYet(what: string, meanwhile?: string): never {
  throw new ChdfError("E-CAPABILITY", `${what} is specified but not implemented yet.`, {
    suggestion: meanwhile ?? "See the open work packages: https://github.com/DevinRB/chdf/issues",
  });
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
