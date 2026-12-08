// Internal column & numeric-expression validation helpers shared by financial packs (`qf`, `macro`, `futures`).
// Never imported by `src/index.ts` (zero bytes in core `@chdf/chdf`).

import type { AnyFrame } from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail, nearest } from "../errors.ts";
import type { Col } from "../sql.ts";
import { isNumeric, type RType } from "../types.ts";

interface FrameCols {
  readonly cols?: readonly Col[];
}

export interface RequireColOptions {
  /** Require the column's unwrapped dtype to be numeric (`int`, `float`, `decimal`, or unresolved `any`). */
  readonly numeric?: boolean;
  /** Calling function label for diagnostics (e.g. `"qf.realizedVol"`). */
  readonly caller?: string;
  /** Option/role label for diagnostics (e.g. `"price"`). */
  readonly label?: string;
}

function formatDtype(rt: RType): string {
  return rt.nullable && rt.text ? `Nullable(${rt.text})` : rt.text || rt.kind;
}

/**
 * Validate a column name against `frame`'s known schema offline (without compiling SQL):
 * - Missing column -> throws `E-NAME` with available columns and closest-match suggestion.
 * - Non-numeric column when `numeric: true` -> throws `E-TYPE` with the column's dtype.
 * - Unknown/dynamic schema (`cols.length === 0`) or unresolved column type (`kind === "any"`) -> falls back gracefully.
 */
export function requireCol(
  frame: AnyFrame,
  name: string,
  opts: RequireColOptions = {},
): Col | undefined {
  const colName = ident(name);
  const cols = (frame as unknown as FrameCols).cols;
  if (!cols || cols.length === 0) return undefined;

  const found = cols.find((c) => c.name === colName);
  if (!found) {
    const names = cols.map((c) => c.name);
    const near = nearest(colName, names);
    const avail =
      names.length <= 12
        ? names.join(", ")
        : `${names.slice(0, 12).join(", ")}, … (${names.length} columns)`;
    const where = opts.caller ? ` in ${opts.caller}()` : "";
    fail("E-NAME", `There is no column ${JSON.stringify(colName)}${where}. Available columns: ${avail}.`, {
      ...(near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {}),
    });
  }

  if (opts.numeric && !isNumeric(found.rt)) {
    const where = opts.caller ? `${opts.caller}()` : "Column";
    const field = opts.label ? ` ({ ${opts.label}: ${JSON.stringify(colName)} })` : ` ${JSON.stringify(colName)}`;
    fail("E-TYPE", `${where}${field} requires a numeric column, but ${JSON.stringify(colName)} has type ${formatDtype(found.rt)}.`, {
      suggestion: `Pass a numeric column (Int, UInt, Float, or Decimal) or cast ${JSON.stringify(colName)} explicitly before calling.`,
    });
  }

  return found;
}

/**
 * Validate a `string | number` pack option against `frame`:
 * - Finite `number` -> valid constant (returns `undefined`).
 * - Non-finite `number` or invalid value -> throws `E-TYPE`.
 * - `string` -> delegates to `requireCol(frame, spec, opts)`.
 */
export function requireColOrConst(
  frame: AnyFrame,
  spec: string | number,
  opts: RequireColOptions = {},
): Col | undefined {
  if (typeof spec === "number") {
    if (!Number.isFinite(spec)) {
      const where = opts.caller ? `${opts.caller}()` : "Option";
      const field = opts.label ? ` (${opts.label})` : "";
      fail("E-TYPE", `${where}${field} must be a finite number or column name, got ${String(spec)}.`);
    }
    return undefined;
  }
  if (typeof spec !== "string") {
    const where = opts.caller ? `${opts.caller}()` : "Option";
    const field = opts.label ? ` (${opts.label})` : "";
    fail("E-TYPE", `${where}${field} must be a finite number or column name.`);
  }
  return requireCol(frame, spec, opts);
}

/** Reject an expression whose known runtime type is non-numeric before casting to `Float64`. */
export function checkNumericExpr(v: unknown, label: string): void {
  const rt = (v as { readonly rt?: RType } | null | undefined)?.rt;
  if (rt && !isNumeric(rt)) {
    fail("E-TYPE", `${label} must be a numeric expression, not ${formatDtype(rt)}.`, {
      suggestion: `Pass a numeric column or expression (Int, UInt, Float, or Decimal) for ${label}.`,
    });
  }
}

/** Whether a validated column's known runtime type is `Decimal` (for exact L5/S13 monetary arithmetic). */
export function isDecimalCol(col: Col | undefined): boolean {
  return col !== undefined && col.rt.kind === "decimal";
}
