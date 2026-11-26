// Errors carry a code and a suggestion (spec §13). Where the place that raises
// one has nothing more exact to say, the suggestion is the code's fix in
// spec/data/errors.json, the text the guide is generated from (spec §14).
//
// The core imports the fixes alone: spec/data/fixes.json is generated from
// errors.json (tools/data.ts), and the `xref` gate fails when the two differ.
// When each code is raised is the guide's to say, in `chdf/guide` (decision 0022).

import type { AdvisoryCode, ErrorCode } from "../spec/contracts.ts";
import fixes from "../spec/data/fixes.json" with { type: "json" };

/** The fix `errors.json` gives for a code. */
export const fixFor = (code: ErrorCode | AdvisoryCode): string => fixes[code];

export class ChdfError extends Error {
  readonly code: ErrorCode;
  readonly suggestion: string;
  readonly expression?: string;

  constructor(code: ErrorCode, message: string, extra: { suggestion?: string; expression?: string } = {}) {
    const suggestion = extra.suggestion ?? fixFor(code);
    super(`${code}: ${message} ${suggestion}`);
    this.name = "ChdfError";
    this.code = code;
    this.suggestion = suggestion;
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
