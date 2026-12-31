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
  LocalFrame,
  Schema,
  Simplify,
  TAny,
  TBool,
  TDecimal,
  TFloat,
  TInt,
  TStr,
  TTime,
  Typed,
  entityKeysTag,
} from "../../spec/contracts.ts";

/** Any row integer expression across all concrete widths (`Int8`..`Int256`, `UInt8`..`UInt256`) and hints. */
export type PackIntExpr = Typed<"row", TInt, boolean>;

/** Any row numeric expression (`Float*`, any concrete `Int*`/`UInt*`, `Decimal*`, or `TAny`), nullable or non-null. */
export type PackNumExpr = Typed<"row", TFloat | TInt | TDecimal | TAny, boolean>;

/** Numeric expression or finite JavaScript number literal accepted by pack helpers. */
export type PackNumInput = PackNumExpr | number;

/** Row `Float64` expression emitted by pack helpers. */
export type PackFloatExpr = Expr<TFloat, boolean>;

/** Any row string expression (including hinted or branded strings) or `TAny`. */
export type PackStrExpr = Typed<"row", TStr<string, string> | TAny, boolean>;

/** Supported telemetry/duration counter units (`"ns" | "us" | "ms" | "s"`). */
export type PackDurationUnit = "ns" | "us" | "ms" | "s";

/** Structural guard matching `Frame<S>`, `LocalFrame<S>`, and `AnyFrame` in O(1) without cross-comparing method tables (decisions 0220, 0223). */
export type FrameLike = {
  readonly untyped: () => unknown;
  readonly info: () => unknown;
};

/** Structural guard matching a `FrameLike` of the same execution kind (`Frame` vs `LocalFrame`) as `F` in O(1) (decision 0223). */
export type MatchingFrame<F extends FrameLike> =
  [F] extends [never]
    ? FrameLike
    : [F] extends [{ readonly sql: unknown }]
      ? FrameLike & { readonly sql: unknown }
      : FrameLike & { readonly sql?: never };

/** Extracts the static schema `S` from a `Frame<S>` or `LocalFrame<S>` in O(1), degrading to `DynamicSchema` for dynamic frames. */
export type SchemaOfFrame<F> =
  [F] extends [never]
    ? DynamicSchema
    : [F] extends [{ readonly sql: unknown }]
      ? [F] extends [Frame<infer S>]
        ? S
        : DynamicSchema
      : [F] extends [LocalFrame<infer S>]
        ? S
        : DynamicSchema;

/** Extracts static `entityKeys` role hint from a `Frame<S, GK, EK>` (returns `never` when unannotated/widened). */
export type EntityKeysOfFrame<F> =
  [F] extends [never]
    ? never
    : F extends { readonly [entityKeysTag]?: infer EK }
      ? (string extends EK ? never : Extract<EK, string>)
      : never;

/** Returns `K` when `K` is a single string literal, or `never` for `never`, unions of 2+ literals, or widened `string`. */
export type SingleLiteralKey<K extends string, Full extends string = K> =
  [K] extends [never]
    ? never
    : string extends K
      ? never
      : K extends string
        ? ([Full] extends [K] ? K : never)
        : never;

/** Extracts a single statically known `entityKeys` column from `F` (returns `never` when unannotated, widened, or multi-column). */
export type SingleEntityKeyOfFrame<F> = SingleLiteralKey<EntityKeysOfFrame<F>>;

/** Preserves `Frame<Out>` for server frames and `LocalFrame<Out>` for local frames in O(1) (decision 0220). */
export type SameFrame<F, Out extends Schema> =
  F extends { readonly sql: unknown } ? Frame<Out> : LocalFrame<Out>;

/** Unpacks a single string or readonly string array option into a union of column name keys. */
export type KeysOf<K extends string | readonly string[] | undefined> =
  K extends readonly (infer E extends string)[]
    ? E
    : K extends string
      ? K
      : never;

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

/** Maps common numeric quantile literals (`0.5`, `0.95`, `0.99`, etc.) to their ClickHouse column suffix cleanly. */
export type QuantilePctName<Q extends number> =
  Q extends 0 ? "0" :
  Q extends 1 ? "100" :
  Q extends 0.01 ? "1" :
  Q extends 0.05 ? "5" :
  Q extends 0.1 ? "10" :
  Q extends 0.25 ? "25" :
  Q extends 0.5 ? "50" :
  Q extends 0.75 ? "75" :
  Q extends 0.9 ? "90" :
  Q extends 0.95 ? "95" :
  Q extends 0.99 ? "99" :
  Q extends 0.999 ? "99_9" :
  string;

/** Builds nullable `Float64` quantile column entries for literal quantile arrays, or `Record<string, ColType<TFloat, true>>` if dynamic. */
export type QuantileCols<
  Qs extends readonly number[],
  Prefix extends string = "p",
  Suffix extends string = "",
> = [Qs[number]] extends [never]
  ? {}
  : string extends QuantilePctName<Qs[number]>
    ? { readonly [k: string]: ColType<TFloat, true> }
    : string extends Prefix
      ? { readonly [k: string]: ColType<TFloat, true> }
      : string extends Suffix
        ? { readonly [k: string]: ColType<TFloat, true> }
        : { readonly [K in `${Prefix}${QuantilePctName<Qs[number]>}${Suffix}`]: ColType<TFloat, true> };

/** Resolves a grouped aggregate output schema from `Keys` picked from `S` (with `FallbackCol` when missing) plus `Added`. */
export type PackAggSchema<
  S extends Schema,
  Keys extends string,
  Added extends Schema,
  FallbackCol extends ColType = ColType<TAny, true>,
> = string extends keyof S
  ? DynamicSchema
  : string extends Keys
    ? DynamicSchema
    : string extends keyof Added
      ? DynamicSchema
      : AsSchema<
          Simplify<
            {
              readonly [K in Keys | keyof Added]: K extends keyof Added
                ? Added[K]
                : K extends keyof S
                  ? S[K]
                  : FallbackCol;
            }
          >
        >;

/** Helper type preserving `ColType<TTime, false>` bucket column when `Every` is definitely provided. */
export type OptionalBucketCol<Every, BucketAs extends string = "bucket"> =
  [Every] extends [undefined]
    ? {}
    : undefined extends Every
      ? { readonly [k: string]: ColType<TTime, false> }
      : string extends BucketAs
        ? { readonly [k: string]: ColType<TTime, false> }
        : { readonly [K in BucketAs]: ColType<TTime, false> };
