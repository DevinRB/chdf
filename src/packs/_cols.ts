// Internal frame, column, prefix & numeric-expression validation helpers shared across packs (`ts`, `qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`).
// Pure helpers with zero runtime dependencies beyond core (`classify`, `errors`, `takes`, `types`).

import type { AnyFrame } from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail, nearest } from "../errors.ts";
import type { Col } from "../sql.ts";
import { atMost, given } from "../takes.ts";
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

export interface RequireFrameOptions {
  /** Require a server ClickHouse `Frame` (with `.sql()`), rejecting `LocalFrame` with `E-UNSUPPORTED-LOCAL`. */
  readonly serverOnly?: boolean;
}

function formatDtype(rt: RType): string {
  return rt.nullable && rt.text ? `Nullable(${rt.text})` : rt.text || rt.kind;
}

/** True when `v` looks like a chdf `Frame` or `LocalFrame` (duck-typed without importing `Fr`). */
export function isFrameLike(v: unknown): v is AnyFrame {
  return Boolean(
    v &&
      typeof v === "object" &&
      typeof (v as { untyped?: unknown }).untyped === "function" &&
      typeof (v as { assign?: unknown }).assign === "function",
  );
}

/**
 * Validate that `frame` is a chdf `Frame` (or `LocalFrame` unless `opts.serverOnly` is set).
 * Rejects `null`, `undefined`, primitives, arrays, and plain objects with `ChdfError("E-TYPE")`.
 */
export function requireFrame(
  frame: unknown,
  caller: string,
  argName?: string,
  opts?: RequireFrameOptions,
): AnyFrame {
  if (!isFrameLike(frame)) {
    const where = argName ? `${caller}(${argName})` : `${caller}()`;
    const got = frame === null ? "null" : frame === undefined ? "undefined" : Array.isArray(frame) ? "array" : typeof frame;
    fail("E-TYPE", `${where} requires a Frame, got ${got}.`, {
      suggestion: "Pass a chdf Frame (from tableRef(), catalog().table(), or toLocal()) or compose via frame.pipe(...).",
    });
  }
  if (opts?.serverOnly && typeof (frame as { sql?: unknown }).sql !== "function") {
    const where = argName ? `${caller}(${argName})` : `${caller}()`;
    fail("E-UNSUPPORTED-LOCAL", `${where} requires a server Frame and is not supported on LocalFrame.`, {
      suggestion: "Run this operation on a ClickHouse Frame (tableRef() / catalog().table()) instead of toLocal().",
    });
  }
  return frame as AnyFrame;
}

/**
 * Wrap a single-frame pack transform builder `(opts?) => FrameFn` for dual-mode calling (decision 0220):
 * - Pipe mode: `frame.pipe(fn(opts?))`
 * - Direct mode: `fn(frame, opts?)` (works on both `Frame` and `LocalFrame`)
 * Enforces strict arity (`<= 2`) and option-key validation (`E-TYPE`) in both modes.
 */
export function dualFrame<F>(
  what: string,
  keys: string,
  build: (opts?: any) => (frame: any) => any,
): F {
  const known = keys ? keys.split(" ") : [];
  return ((...args: unknown[]): unknown => {
    atMost(what, 2, args.length);
    if (args.length === 0) return build();
    if (args.length === 1) {
      const a0 = args[0];
      if (isFrameLike(a0)) return build()(a0);
      if (known.length) given(a0, what, ...known);
      return build(a0);
    }
    const frame = requireFrame(args[0], what);
    const a1 = args[1];
    if (known.length) given(a1, what, ...known);
    return build(a1)(frame);
  }) as unknown as F;
}

/**
 * Validate an optional `prefix` string option (`undefined` defaults to `""`).
 * Rejects non-string values (e.g. numbers, booleans, null, objects) with `ChdfError("E-TYPE")`.
 */
export function requirePrefix(prefix: unknown, caller: string): string {
  if (prefix === undefined) return "";
  if (typeof prefix !== "string") {
    fail("E-TYPE", `${caller}({ prefix }) must be a string, got ${prefix === null ? "null" : typeof prefix}.`, {
      suggestion: 'Pass a string prefix (e.g. "port_") or omit prefix.',
    });
  }
  return prefix;
}

/**
 * Validate a column name against `frame`'s known schema offline (without compiling SQL):
 * - Non-Frame argument -> throws `E-TYPE`.
 * - Missing column -> throws `E-NAME` with available columns and closest-match suggestion.
 * - Non-numeric column when `numeric: true` -> throws `E-TYPE` with the column's dtype.
 * - Unknown/dynamic schema (`cols.length === 0`) or unresolved column type (`kind === "any"`) -> falls back gracefully.
 */
export function requireCol(
  frame: AnyFrame,
  name: string,
  opts: RequireColOptions = {},
): Col | undefined {
  requireFrame(frame, opts.caller ?? "requireCol");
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
