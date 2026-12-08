// Internal shared type helpers for official chdf packs (`qf`, `macro`, `futures`, `otel`).
// Zero runtime code; inlined cleanly into each emitted `dist/packs/*.d.ts` by `tools/build.ts`
// so published pack declarations remain self-contained with zero internal relative imports.

import type {
  AsSchema,
  ColType,
  DynamicSchema,
  Expr,
  Frame,
  Joined,
  Schema,
  TAny,
  TBool,
  TDecimal,
  TFloat,
  TInt,
  TStr,
  Typed,
} from "../../spec/contracts.ts";

/** Any row integer expression across all concrete widths (`Int8`..`Int256`, `UInt8`..`UInt256`) and hints. */
export type PackIntExpr = Typed<"row", TInt, boolean>;

/** Any row numeric expression (`Float*`, any concrete `Int*`/`UInt*`, `Decimal*`, or `TAny`), nullable or non-null. */
export type PackNumExpr = Typed<"row", TFloat | TInt | TDecimal | TAny, boolean>;

/** Numeric expression or finite JavaScript number literal accepted by pack helpers. */
export type PackNumInput = PackNumExpr | number;

/** Row `Float64` expression emitted by pack helpers. */
export type PackFloatExpr = Expr<TFloat, boolean>;

/** Any row string expression (including hinted strings) or `TAny`. */
export type PackStrExpr = Typed<"row", TStr | TAny, boolean>;

/** Extracts the static schema `S` from a `Frame<S>`, degrading to `DynamicSchema` for `AnyFrame`. */
export type SchemaOfFrame<F> = F extends Frame<infer S> ? S : DynamicSchema;

/** Preserves static schema `S` while adding/replacing `Added`; degrades to `DynamicSchema` only when `S` is dynamic. */
export type PackAssign<S extends Schema, Added extends Schema> =
  string extends keyof S
    ? DynamicSchema
    : {
        readonly [K in keyof S | keyof Added]: K extends keyof Added
          ? Added[K]
          : K extends keyof S
            ? S[K]
            : never;
      };

/** Adds a single nullable `Float64` column `As` to `S` (or degrades to `DynamicSchema` if `S` or `As` is dynamic). */
export type PackSingleFloat<S extends Schema, As extends string> =
  string extends As ? DynamicSchema : PackAssign<S, { readonly [K in As]: ColType<TFloat, true> }>;

/** Adds a set of prefixed nullable `Float64` columns `${Prefix}${Names}` to `S`. */
export type PackFloatFields<S extends Schema, Prefix extends string, Names extends string> =
  string extends Prefix ? DynamicSchema : PackAssign<S, { readonly [K in `${Prefix}${Names}`]: ColType<TFloat, true> }>;

/** Output schema for Newton-Raphson solvers emitting `<As>`, `<As>_residual`, and `<As>_converged`. */
export type PackSolverSchema<S extends Schema, As extends string> =
  string extends As
    ? DynamicSchema
    : PackAssign<
        S,
        {
          readonly [K in As | `${As}_residual` | `${As}_converged`]: K extends `${As}_converged`
            ? ColType<TBool, false>
            : ColType<TFloat, true>;
        }
      >;

/** Output schema for backward `asofJoin`-based pack transforms (`vintageAsOf`, `executionVsMid`). */
export type PackAsofSchema<
  L extends Schema,
  R extends Schema,
  On extends string,
  How extends "left" | "inner",
  RS extends string,
> = string extends keyof L
  ? DynamicSchema
  : string extends keyof R
    ? DynamicSchema
    : string extends On
      ? DynamicSchema
      : string extends RS
        ? DynamicSchema
        : AsSchema<Joined<L, R, On, How, RS>>;
