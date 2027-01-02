/**
 * chdf — Contracts (spec v0.5)
 *
 * Companion to `spec/spec.md`. Section, law, rule and question
 * numbers (§, L, S, O) refer to that document. Appendix B of the spec lists
 * every change from the v0.4 contracts.
 *
 * Declarations only. This file fixes shapes and static types, not behaviour.
 * It type-checks under `--strict` on TypeScript 5.0 and later; `const` type
 * parameters set that floor.
 *
 * Names: the project and its packages are `chdf`. The command-line tool,
 * and the conventional name of a connection, is `chdf`.
 *
 *  1. Classified strings and exact values        §3.1 rules 3, 4, 8; L8
 *  2. Server types, the catalog and domains      §4, §6.1
 *  3. Roles, laws and the ledger                 §8
 *  4. Plan: the canonical, serialisable form     §3.1
 *  5. Static types of the builder                §6
 *  6. Expressions and reductions                 §5.3, §7
 *  7. Frame: verbs, discovery, terminals         §4.4, §5.1, §5.2
 *     (`AnyFrame` is the type to accept when the schema does not matter)
 *  8. Compiled queries, errors, advisories       §3.1, §10, §13
 *  9. Results                                    §6.3, §13
 * 10. Catalog, connection, transport             §4.1, §9, §11
 * 11. Sealing                                    §12.2
 * 12. Packs, local execution, fixtures           §5.6, §5.7, §14
 *
 * Two standing caveats.
 *
 * (a) The static typing rules in sections 5 and 6 mirror the server's. They
 *     are provisional: the types conformance suite compares them with
 *     `DESCRIBE`, and where they disagree this file is wrong (§6.1).
 * (b) Sections 2, 3, 8 and 9 describe derived data. None of it is ever
 *     stored in a `Plan` (§3.1 rule 1). Declarations are different: a stated
 *     type, stated roles and stated laws are plan nodes (§3.1).
 */

declare global {
  interface SymbolConstructor {
    readonly asyncDispose: unique symbol;
  }
}

// ============================================================================
// 1. Classified strings and exact values
// ============================================================================

export declare const brand: unique symbol;

/**
 * A string that has passed a named check. A plain string is not assignable,
 * so hand-written JSON cannot be used as a `Plan`; it has to go through
 * `loadPlan` (L11).
 */
export type Brand<Base, Name extends string> = Base & { readonly [brand]: Name };

/** A database, table, column or alias name. Always emitted quoted. */
export type Ident = Brand<string, "Ident">;

/** A server function name, checked against the server's list or a safe-mode allow-list. */
export type FnName = Brand<string, "FnName">;

/** A ClickHouse type string, checked against the type grammar. */
export type TypeText = Brand<string, "TypeText">;

/** A query-parameter or lambda-variable name: `/^[A-Za-z_][A-Za-z0-9_]*$/`. */
export type ParamName = Brand<string, "ParamName">;

/** An IANA time-zone name. */
export type TzName = Brand<string, "TzName">;

/** A collation name: a word, `/^[A-Za-z][A-Za-z0-9_]*$/` (decisions/0037). */
export type CollationName = Brand<string, "CollationName">;

/** Raw SQL text from the `sql` template. Refused in safe mode and by `seal` unless allow-listed. */
export type RawSql = Brand<string, "RawSql">;

/**
 * The one canonical spelling of a value of a known type (§3.1 rules 3, 4):
 * integers without leading zeros, decimals padded to their scale, floats in
 * shortest round-trip form plus "NaN", "Infinity" and "-Infinity", instants
 * as integer ticks at the type's precision.
 */
export type CanonicalText = string;

/** A literal or parameter value. Scalars are canonical text; never a JS number or bigint. */
export type LiteralValue = null | CanonicalText | readonly LiteralValue[];

export type TimeUnit =
  | "nanosecond"
  | "microsecond"
  | "millisecond"
  | "second"
  | "minute"
  | "hour"
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year";

/** Units with a fixed length. A day is 86 400 seconds, not a calendar day. */
export type FixedTimeUnit = Exclude<TimeUnit, "month" | "quarter" | "year">;

type FixedSuffix = "ns" | "us" | "ms" | "s" | "m" | "h" | "d" | "w";
type CalendarSuffix = "mo" | "q" | "y";

/** What a user may write where a fixed length is required: window lengths, tolerances, TTLs. */
export type FixedDurationInput =
  | `${number}${FixedSuffix}`
  | readonly [amount: number, unit: FixedTimeUnit];

/** What a user may write for a bucket step. */
export type DurationInput =
  | FixedDurationInput
  | `${number}${CalendarSuffix}`
  | readonly [amount: number, unit: TimeUnit];

/** Canonical fixed duration: "5m", [5, "minute"] and "300s" all become the same value. */
export interface FixedDuration {
  readonly kind: "fixed";
  /** Whole nanoseconds. */
  readonly ns: CanonicalText;
}

/** Canonical calendar duration. A quarter is 3 months, a year 12. */
export interface CalendarDuration {
  readonly kind: "calendar";
  readonly months: number;
}

export type Duration = FixedDuration | CalendarDuration;

// ============================================================================
// 2. Server types, the catalog and domains
// ============================================================================

export type IntWidth = 8 | 16 | 32 | 64 | 128 | 256;
export type DateTimePrecision = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/**
 * A ClickHouse type as the client models it (§6.1). Anything outside the
 * closed subset is `opaque`: selectable, transportable as text, and without
 * client-side operators.
 *
 * A server type never carries observed values. Those live in `Observations`.
 */
/** ClickHouse native geospatial type names (§6.1, decision 0258). */
export type GeoKind =
  | "Point"
  | "Ring"
  | "LineString"
  | "MultiPoint"
  | "MultiLineString"
  | "Polygon"
  | "MultiPolygon"
  | "Geometry";

/** JavaScript representations of ClickHouse native geospatial types (frozen coordinate tuples/arrays, `(lon, lat)` order; L5, decision 0258). */
export type GeoPoint = readonly [lon: number, lat: number];
export type GeoRing = readonly GeoPoint[];
export type GeoLineString = readonly GeoPoint[];
export type GeoMultiPoint = readonly GeoPoint[];
export type GeoMultiLineString = readonly GeoLineString[];
export type GeoPolygon = readonly GeoRing[];
export type GeoMultiPolygon = readonly GeoPolygon[];

/** Discriminated JavaScript representation of ClickHouse `Geometry` Variant rows (preserving branch identity across `Ring`/`LineString`/`MultiPoint`; L4, L5, decision 0258). */
export type GeoGeometryValue =
  | { readonly type: "Point"; readonly coordinates: GeoPoint }
  | { readonly type: "Ring"; readonly coordinates: GeoRing }
  | { readonly type: "LineString"; readonly coordinates: GeoLineString }
  | { readonly type: "MultiPoint"; readonly coordinates: GeoMultiPoint }
  | { readonly type: "MultiLineString"; readonly coordinates: GeoMultiLineString }
  | { readonly type: "Polygon"; readonly coordinates: GeoPolygon }
  | { readonly type: "MultiPolygon"; readonly coordinates: GeoMultiPolygon };

export type ChDtype =
  | { readonly kind: "bool" }
  | { readonly kind: "int"; readonly bits: IntWidth; readonly signed: boolean }
  | { readonly kind: "float"; readonly bits: 32 | 64 }
  | { readonly kind: "decimal"; readonly precision: number; readonly scale: number }
  | { readonly kind: "string"; readonly fixed?: number }
  | { readonly kind: "date"; readonly wide: boolean }
  | { readonly kind: "datetime"; readonly timezone?: string }
  | { readonly kind: "datetime64"; readonly precision: DateTimePrecision; readonly timezone?: string }
  | { readonly kind: "enum"; readonly bits: 8 | 16; readonly members: readonly (readonly [label: string, value: number])[] }
  | { readonly kind: "json"; readonly text?: string; readonly shared?: readonly { readonly path: string; readonly dtype: ChDtype }[] }
  | { readonly kind: "uuid" }
  | { readonly kind: "ipv4" }
  | { readonly kind: "ipv6" }
  | { readonly kind: "geo"; readonly geo: GeoKind }
  | { readonly kind: "nullable"; readonly inner: ChDtype }
  | { readonly kind: "lowCardinality"; readonly inner: ChDtype }
  | { readonly kind: "simpleAggregateFunction"; readonly fn: string; readonly inner: ChDtype }
  | { readonly kind: "array"; readonly item: ChDtype }
  | { readonly kind: "map"; readonly key: ChDtype; readonly value: ChDtype }
  | { readonly kind: "tuple"; readonly elements: readonly { readonly name?: string; readonly dtype: ChDtype }[] }
  | { readonly kind: "opaque"; readonly text: string };

// ---- Domains: what values a column can hold (§4.2) ---------------------------

/**
 * How far a list or a range can be trusted. Only a type closes a domain.
 *   closed     the type admits nothing else: Enum labels, Bool
 *   declared   a recognised CHECK constraint, or a person's annotation
 *   observed   read from the data, by one identity at one time
 * A value outside a closed list is `E-VALUE`. Outside the others it is at
 * most the advisory `A-VALUE-OUTSIDE` (S25, L14).
 */
export type Standing = "closed" | "declared" | "observed";

export type DomainSource = "type" | "constraint" | "annotation" | "dictionary" | "observation";

export interface DomainValue {
  /** Canonical text, so wide integers and decimals stay exact (§3.1 rule 3). NULL is a value (S5). */
  readonly value: CanonicalText | null;
  /** A display name, when the stored value is a code (§4.3). */
  readonly label?: string;
  /** Rows holding the value when it was observed. Absent when read without counts (§4.4). */
  readonly count?: CanonicalText;
}

/**
 * Where display names come from when the stored value is a code. ClickHouse
 * has no foreign keys, so this is always an annotation (§4.3).
 */
export interface LabelSource {
  readonly dictionary: string;
  readonly attribute: string;
}

/**
 * Stamps anything read from data (L14). An observed list is true of what
 * that identity could see, since row policies apply.
 */
export interface ObservedStamp {
  readonly at: string;
  readonly identity: string;
  /** False when the read stopped at the discovery bound or a list was cut by its limit (§4.5). */
  readonly complete: Completeness;
}

/**
 * What is known about the values a column can hold. Both parts are optional.
 * A domain with neither is open: nothing is known beyond the type.
 */
export interface Domain {
  readonly list?: {
    readonly standing: Standing;
    readonly sources: readonly DomainSource[];
    readonly values: readonly DomainValue[];
    /** Present when `standing` is "observed". */
    readonly observed?: ObservedStamp;
  };
  /** Bounds in canonical text (inclusive unless `minExclusive` / `maxExclusive` is true). Never closed. */
  readonly range?: {
    readonly standing: "declared" | "observed";
    readonly min?: CanonicalText;
    readonly max?: CanonicalText;
    readonly minExclusive?: boolean;
    readonly maxExclusive?: boolean;
    readonly observed?: ObservedStamp;
  };
  /** Regex pattern constraint (RE2 syntax, e.g. from `CHECK match(col, ...)` or `startsWith(col, ...)`). */
  readonly pattern?: {
    readonly standing: "declared";
    readonly regex: string;
    readonly sources: readonly DomainSource[];
  };
  /** String character/byte length bounds (e.g. from `CHECK length(col) ...`, `notEmpty(col)`, or `col != ''`). */
  readonly length?: {
    readonly standing: "declared";
    readonly min?: number;
    readonly max?: number;
    readonly sources: readonly DomainSource[];
  };
  readonly labels?: LabelSource;
}

// ---- The catalog (§4.1) ------------------------------------------------------

/** Key membership as `system.columns` reports it. A filter on a leading sorting-key column is cheap (§11.1). */
export interface KeyFlags {
  readonly sorting: boolean;
  readonly primary: boolean;
  readonly partition: boolean;
  readonly sampling: boolean;
}

/** A column as the catalog knows it. Everything here is metadata: reading it scans no data. */
export interface ColumnInfo {
  readonly name: string;
  readonly position: number;
  readonly typeText: string;
  readonly dtype: ChDtype;
  /** Never copied into a result schema or a manifest (§12.2). */
  readonly comment?: string;
  readonly keys: KeyFlags;
  readonly defaultKind?: "DEFAULT" | "MATERIALIZED" | "ALIAS";
  /** Compressed size on disk, a hint at what scanning the column costs. */
  readonly compressedBytes?: CanonicalText;
  /** Statistics types the column has, such as MinMax (§4.5). */
  readonly statistics?: readonly string[];
  /** The closed and declared parts only. What was observed lives in `Observations`. */
  readonly domain: Domain;
}

/**
 * A column of a result or of a frame's derived schema: a name and a type, nothing else.
 * In a result, `typeText` is the server's own text. In a schema chdf derives offline it
 * names the type without `LowCardinality`, and `dtype` has no such wrapper: the server adds
 * and drops that encoding by itself, so `meta.schemaDrift` compares the two with it taken
 * out of both (§6.2).
 */
export interface ResultColumn {
  readonly name: string;
  readonly typeText: string;
  readonly dtype: ChDtype;
  /** Set when an approximate reduction produced the column (S11). */
  readonly approximate?: true;
  /**
   * Set when the transport projection sent the column as text: an opaque
   * type, under every codec (§9.3). The value keeps its name from when JSON
   * was a codec.
   */
  readonly transport?: "json-text";
}

/**
 * A table constraint. `check` is verified on insert, and not against rows
 * stored before it was added. `assume` is never enforced: shown, not relied
 * on. `recognised` is true for a `check` whose expression has one of the four
 * shapes that become a declared domain (§4.2), and never for an `assume`.
 */
export interface ConstraintInfo {
  readonly name: string;
  readonly kind: "check" | "assume";
  readonly expression: string;
  readonly recognised: boolean;
}

/** A named aggregate or derived measure stored in a catalog snapshot as a validated IR expression node (§4.3, decisions 0082, 0137). */
export interface NamedMeasure {
  readonly name: string;
  /** Validated core IR expression node (same closed grammar as `loadPlan`, no raw SQL fragments). */
  readonly expr: unknown;
  /** `"base"` (default) evaluates as a pre-aggregation reduction; `"derived"` evaluates post-aggregation over other declared measures. */
  readonly kind?: "base" | "derived";
  /** Declared measure names referenced by a `"derived"` measure. */
  readonly deps?: readonly string[];
  readonly description?: string;
  readonly unit?: string;
  /** Optional additivity/unit role propagated onto `summarize()` outputs (decision 0137). */
  readonly role?: Measure;
}

/** A named derived row dimension stored in a catalog snapshot as a validated IR expression node (§4.3, decision 0082). */
export interface NamedDimension {
  readonly name: string;
  /** Validated core IR row expression node (same closed grammar as `loadPlan`, no raw SQL fragments). */
  readonly expr: unknown;
  readonly description?: string;
}

/** A declared equi relation (1:1, m:1, 1:m, m:n) or point-in-time as-of relation from this table to another catalog table (§4.3, decisions 0082, 0131, 0250). */
export type TableRelation =
  | {
      readonly kind?: "equi";
      readonly name: string;
      readonly to: { readonly database?: string; readonly table: string };
      readonly on: readonly (readonly [left: string, right: string])[];
      readonly expect?: "1:1" | "m:1";
      readonly cardinality?: "1:1" | "m:1" | "1:m" | "m:n";
      readonly how?: "left" | "inner";
    }
  | {
      readonly kind: "asof";
      readonly name: string;
      readonly to: { readonly database?: string; readonly table: string };
      readonly on?: readonly (readonly [left: string, right: string])[];
      readonly time: readonly [left: string, right: string];
      readonly direction?: "backward" | "forward";
      readonly tolerance?: FixedDuration;
      readonly allowExact?: boolean;
      readonly how?: "left" | "inner";
      readonly tieBreak?: "unique" | readonly string[];
      readonly recordedAt?:
        | { readonly left: string; readonly right: string; readonly allowExact?: boolean }
        | { readonly right: string; readonly cutoff?: string; readonly allowExact?: boolean };
    };

/** Semantic model overlay passed to `chdf pull` to bake measures, derived dimensions, relations, uniqueness laws, and roles into a snapshot. */
export interface TableSemanticsOverlay {
  readonly database: string;
  readonly table: string;
  readonly measures?: readonly NamedMeasure[];
  readonly dimensions?: readonly NamedDimension[];
  readonly relations?: readonly TableRelation[];
  readonly unique?: readonly (readonly string[])[];
  readonly roles?: Roles;
}

/** A MergeTree projection extracted from table DDL (§4.1). */
export interface ProjectionInfo {
  readonly name: string;
  readonly orderBy: readonly string[];
  readonly groupBy?: readonly string[];
}

/** A data-skipping index extracted from table DDL (§4.1). */
export interface SkipIndexInfo {
  readonly name: string;
  readonly expression: string;
  readonly type: string;
  readonly granularity?: number;
}

/** Classification of a catalog relation that executes or materializes a query (§4.1). */
export type ViewKind = "view" | "materialized" | "refreshable" | "live" | "window";

/** Refresh cadence and lineage metadata parsed from a Refreshable Materialized View DDL (§4.1). */
export interface RefreshMeta {
  readonly mode: "every" | "after";
  readonly interval: string;
  readonly offset?: string;
  readonly empty?: boolean;
  readonly append?: boolean;
  readonly randomize?: string;
  readonly dependsOn?: readonly TableName[];
}

/** Query target, source lineage, refresh metadata, and view parameters parsed from view DDL (§4.1). */
export interface ViewMeta {
  readonly target?: TableName;
  readonly sources?: readonly TableName[];
  readonly refresh?: RefreshMeta;
  readonly populate?: boolean;
  /** Declared `{name:Type}` parameters extracted from a `ParameterizedView` query definition (§4.1). */
  readonly parameters?: readonly (readonly [name: string, typeText: string])[];
}

/** Back-reference onto a target storage table populated by a Refreshable Materialized View (§4.1). */
export interface RmvSourceInfo {
  readonly database: string;
  readonly view: string;
  readonly cadence?: string;
  readonly append?: boolean;
  readonly sources?: readonly TableName[];
}

export interface TableInfo {
  readonly database: string;
  readonly table: string;
  readonly engine: string;
  readonly comment?: string;
  readonly sortingKey: readonly string[];
  readonly primaryKey: readonly string[];
  readonly partitionKey?: string;
  readonly samplingKey?: string;
  /** Totals as the server reports them. Absent for engines that do not track them. */
  readonly rows?: CanonicalText;
  readonly bytes?: CanonicalText;
  /** In declaration order. An array, so a column named "2024" keeps its place. */
  readonly columns: readonly ColumnInfo[];
  readonly constraints: readonly ConstraintInfo[];
  readonly roles: TableRoles;
  /** Optional MergeTree projections and data-skipping indexes extracted from table DDL (§4.1). */
  readonly projections?: readonly ProjectionInfo[];
  readonly skipIndexes?: readonly SkipIndexInfo[];
  /** Present and `true` for View / MaterializedView / LiveView / WindowView / ParameterizedView relations (§4.1). */
  readonly isView?: boolean;
  /** Classification for view-backed catalog entries (§4.1). */
  readonly viewKind?: ViewKind;
  /** Parsed view target/sources/refresh metadata when server DDL is readable (§4.1). */
  readonly viewMeta?: ViewMeta;
  /** Present on storage target tables populated by a Refreshable Materialized View (§4.1). */
  readonly rmvSourceView?: RmvSourceInfo;
  /** Optional declarative model entries stored as validated IR trees / relation specs (§4.3, decisions 0082, 0137). */
  readonly measures?: readonly NamedMeasure[];
  readonly dimensions?: readonly NamedDimension[];
  readonly relations?: readonly TableRelation[];
  readonly unique?: readonly (readonly string[])[];
}

/** A dictionary: the source of labels for a code column (§4.3). */
export interface DictionaryInfo {
  readonly database: string;
  readonly name: string;
  readonly keys: readonly (readonly [name: string, typeText: string])[];
  readonly attributes: readonly (readonly [name: string, typeText: string])[];
  /** Normalized uppercase ClickHouse dictionary layout from `LAYOUT(...)` (e.g. `"FLAT"`, `"HASHED"`, `"POLYGON"`, `"RANGE_HASHED"`; decision 0258). */
  readonly layout?: string;
  /** Validity range column names from `RANGE(MIN min MAX max)` when present (decision 0258). */
  readonly range?: readonly [min: string, max: string];
  readonly elements?: CanonicalText;
  readonly comment?: string;
}

/**
 * What one bounded read found in one column (§4.5). Data, not schema: kept
 * beside the catalog and out of server types, plans, result schemas and
 * manifests (L14).
 */
export interface Observations {
  readonly database: string;
  readonly table: string;
  readonly column: string;
  readonly observed: ObservedStamp;
  /** Most frequent first, or ordered by value when read without counts. */
  readonly values?: readonly DomainValue[];
  readonly range?: { readonly min?: CanonicalText; readonly max?: CanonicalText };
  /** `exact` is false unless exact counting was asked for (S11). */
  readonly distinct?: { readonly count: CanonicalText; readonly exact: boolean };
  readonly nulls?: CanonicalText;
  readonly mapKeys?: readonly string[];
  readonly jsonPaths?: readonly (readonly [path: string, typeText: string])[];
}

export interface CatalogSnapshot {
  readonly snapshotVersion: "0.5";
  readonly serverVersion: string;
  /** When `chdf pull` wrote it. `E-VALUE` names this date when a label is missing (§4.5). */
  readonly pulledAt: string;
  /** Hash of the visible (database, table, column, type) tuples. Observations are not part of it. */
  readonly catalogVersion: string;
  readonly tables: readonly TableInfo[];
  readonly dictionaries: readonly DictionaryInfo[];
  /**
   * The functions the server lists, against which `fn.*` and `aggFn.*` are checked at plan compile (§3.1 rule 8, §5.5).
   * Absent from a snapshot pulled without them: a frame of its tables then compiles no call.
   */
  readonly functions?: ServerFunctions;
  /** From `chdf pull --profile`. Absent in any snapshot meant for a public build unless allow-listed. */
  readonly observations?: readonly Observations[];
}

/**
 * Structural shape accepted from raw JSON imports (`import snapshot from "./catalog.json"`)
 * without `as unknown as CatalogSnapshot`; `catalog()` validates every field at runtime (`E-IR`, §4.1, L11, decision 0186).
 */
export interface CatalogSnapshotLike {
  readonly snapshotVersion: string;
  readonly serverVersion: string;
  readonly pulledAt: string;
  readonly catalogVersion: string;
  readonly tables: readonly {
    readonly database: string;
    readonly table: string;
    readonly engine: string;
    readonly sortingKey: readonly string[];
    readonly primaryKey: readonly string[];
    readonly columns: readonly {
      readonly name: string;
      readonly position: number;
      readonly typeText: string;
      readonly dtype: { readonly kind: string };
      readonly keys: {
        readonly sorting: boolean;
        readonly primary: boolean;
        readonly partition: boolean;
        readonly sampling: boolean;
      };
      readonly domain: object;
    }[];
    readonly constraints: readonly {
      readonly name: string;
      readonly kind: string;
      readonly expression: string;
      readonly recognised: boolean;
    }[];
    readonly roles: {
      readonly inferred: object;
      readonly annotated: object;
    };
  }[];
  readonly dictionaries: readonly {
    readonly database: string;
    readonly name: string;
    readonly keys: readonly (readonly string[])[];
    readonly attributes: readonly (readonly string[])[];
    readonly layout?: string;
    readonly range?: readonly string[];
  }[];
  readonly functions?: {
    readonly scalar: readonly string[];
    readonly aggregate: readonly string[];
    readonly combinators: readonly string[];
    readonly signatures?: Readonly<Record<string, string>>;
  };
  readonly observations?: readonly object[];
}

/** Either a strongly typed `CatalogSnapshot` or a raw JSON-imported `CatalogSnapshotLike` validated at runtime (decision 0186). */
export type CatalogSnapshotInput = CatalogSnapshot | CatalogSnapshotLike;

/** What `system.functions` and `system.aggregate_function_combinators` list, each in name order. */
export interface ServerFunctions {
  readonly scalar: readonly FnName[];
  readonly aggregate: readonly FnName[];
  /** What may follow an aggregate's name and make another (`If`, `State`). */
  readonly combinators: readonly string[];
  /** Optional function signatures from ClickHouse 26.11+ `system.functions.signature` (ADR 0245). */
  readonly signatures?: Readonly<Record<string, string>>;
}

/** Names a table. A catalog table handle is one, so it can be passed directly. */
export interface TableName {
  readonly database: string;
  readonly table: string;
}

/** A catalog column that a frame's column passes through unchanged (§8.1). */
export interface ColumnOrigin {
  readonly database: string;
  readonly table: string;
  readonly column: string;
}

// ============================================================================
// 3. Roles, laws and the ledger
// ============================================================================

export type Measure<Col extends string = string> =
  | {
      readonly kind: "additive";
      readonly unit?: string;
      readonly currency?: string;
      readonly currencyColumn?: Col;
      readonly unitColumn?: Col;
      readonly qualifiedBy?: readonly Col[];
      readonly unitMultiplier?: number;
    }
  | {
      /**
       * Rolled up by its numerator and its denominator, never directly: its `sum`, `mean` and `ewm` are `E-ROLE`, and
       * its `wavg` unless weighted by its denominator. What picks a value or counts them is not a roll-up (§8.1).
       */
      readonly kind: "ratio";
      readonly numerator: Col;
      readonly denominator: Col;
      /** For example 10 000 for basis points. */
      readonly scale?: number;
      readonly currencyColumn?: Col;
      readonly unitColumn?: Col;
      readonly qualifiedBy?: readonly Col[];
      readonly unitMultiplier?: number;
    }
  | {
      /** A level, such as a balance. `first`, `last` and `mean` are allowed across time; `sum` is `E-ROLE`. */
      readonly kind: "snapshot";
      readonly entityKey: readonly Col[];
      readonly unit?: string;
      readonly currency?: string;
      readonly currencyColumn?: Col;
      readonly unitColumn?: Col;
      readonly qualifiedBy?: readonly Col[];
      readonly unitMultiplier?: number;
    }
  | {
      /**
       * A measure that cannot be summed or averaged across rows. Its `sum`, `mean`, `ewm` and `wavg` are `E-ROLE`;
       * `min`, `max`, `count`, `nunique`, `first` and `last` are allowed (§8.1).
       */
      readonly kind: "nonAdditive";
      readonly reason?: string;
      readonly unit?: string;
      readonly currency?: string;
      readonly currencyColumn?: Col;
      readonly unitColumn?: Col;
      readonly qualifiedBy?: readonly Col[];
      readonly unitMultiplier?: number;
    }
  | {
      /** Retracts an earlier measure role in `withRoles` (mirroring `{ enabled: false }` on `Dimension`), leaving the column unroled (§8.1, decision 0099). */
      readonly kind: "none";
    };

/**
 * What a dimension annotation adds to a column (§4.3). It changes no result,
 * so it is never a ledger entry.
 */
export interface Dimension {
  /** A list a person declares, for a column whose type does not close it. Standing: declared. */
  readonly values?: readonly string[];
  readonly labels?: LabelSource;
  /** False removes an inferred dimension. */
  readonly enabled?: boolean;
}

/** Declares the numbering system an identifier column holds (§8.1). */
export type IdentifierRole =
  | { readonly scheme: string }
  | { readonly enabled: false };

export interface Roles {
  /** Columns identifying a series. */
  readonly entityKeys?: readonly string[];
  readonly eventTime?: string;
  readonly tieBreakSeq?: string;
  /**
   * The `[start, end)` interval a row describes (§8): either two columns `[start, end]`, or a
   * resample bucket's span over its label column `{ column, step, label }` (decision 0085).
   */
  readonly validInterval?:
    | readonly [start: string, end: string]
    | { readonly column: string; readonly step: Duration; readonly label: "left" | "right" };
  /**
   * When the row became observable (§8). `offset`, when present, is added to `column` (for a
   * left-labelled resample bucket whose end is `column + step`, decision 0085). `collapsed`
   * marks a frame whose revisions were folded without an `asOf` bound (§8.1).
   */
  readonly knownAt?: { readonly column: string; readonly offset?: Duration; readonly collapsed?: true };
  /** Timestamp when the row was recorded or ingested in storage (system-recording clock, §8.1). */
  readonly recordedAt?: { readonly column: string; readonly offset?: Duration; readonly collapsed?: true };
  /** Stands in for a missing `knownAt`. Always reported as an assumption. */
  readonly assumedLag?: FixedDuration;
  readonly measures?: readonly (readonly [column: string, measure: Measure])[];
  /** Columns people filter and group by. Inferred from Enum, Bool and LowCardinality types (§4.3). */
  readonly dimensions?: readonly (readonly [column: string, dimension: Dimension])[];
  /** Numbering schemes declared per identifier column (§8.1). Never inferred unless extracted from prefix constraints. */
  readonly identifiers?: readonly (readonly [column: string, identifier: IdentifierRole])[];
  /** Marks a declared identity concordance/bridge table, suppressing A-SCHEME-MISMATCH on joins and comparisons (§8.1). */
  readonly concordance?: boolean;
  readonly lateness?: FixedDuration;
  readonly appendOnly?: boolean;
  /**
   * Declares that the entity keys and the event time identify a row where
   * there is no tie-break column. An annotated `tieBreakSeq` already states
   * the same of the three together (§8.4).
   */
  readonly uniqueOrder?: boolean;
  /**
   * Declares that `entityKeys` alone uniquely identify a row (independent of `eventTime`),
   * supplying assumed uniqueness evidence for joins, deduplication, and total order (§8.4, decision 0108).
   */
  readonly uniqueKeys?: boolean;
  /**
   * Explicit modeling assumptions recorded on this frame (propagated to `ledger()` as
   * `{ verdict: "assumed", source: "model" }` and surfaced by `advise()` as `A-MODEL-ASSUMPTION`, decision 0131).
   */
  readonly assumptions?: readonly string[];
}

/** Ergonomic identifier role input: canonical `IdentifierRole` or bare scheme string (decision 0191). */
export type IdentifierRoleInput = IdentifierRole | string;

/** Ergonomic clock role input: bare column name or `{ column, offset?, collapsed? }` accepting `DurationInput` offsets (decision 0191). */
export type ClockRoleInput<Col extends string = string> =
  | Col
  | { readonly column: Col; readonly offset?: Duration | DurationInput; readonly collapsed?: true };

/** Ergonomic `validInterval` role input accepting `DurationInput` steps (decision 0191). */
export type ValidIntervalInput<Col extends string = string> =
  | readonly [start: Col, end: Col]
  | { readonly column: Col; readonly step: Duration | DurationInput; readonly label: "left" | "right" };

/**
 * Roles constrained to the columns of a known schema `S`, for `frame.withRoles`,
 * `tableRef(..., { roles })`, and `ModelOverlay` (decisions 0182, 0191).
 * Accepts `FixedDurationInput`/`DurationInput` strings and tuples, bare `knownAt`/`recordedAt`
 * column names, and plain record maps for `measures`, `dimensions`, and `identifiers`.
 */
export interface ScopedRoles<Col extends string = string> {
  readonly entityKeys?: readonly Col[];
  readonly eventTime?: Col;
  readonly tieBreakSeq?: Col;
  readonly validInterval?: ValidIntervalInput<Col>;
  readonly knownAt?: ClockRoleInput<Col>;
  readonly recordedAt?: ClockRoleInput<Col>;
  readonly assumedLag?: FixedDuration | FixedDurationInput;
  readonly measures?:
    | readonly (readonly [column: Col, measure: Measure<Col>])[]
    | { readonly [K in Col]?: Measure<Col> };
  readonly dimensions?:
    | readonly (readonly [column: Col, dimension: Dimension])[]
    | { readonly [K in Col]?: Dimension };
  readonly identifiers?:
    | readonly (readonly [column: Col, identifier: IdentifierRoleInput])[]
    | { readonly [K in Col]?: IdentifierRoleInput };
  readonly concordance?: boolean;
  readonly lateness?: FixedDuration | FixedDurationInput;
  readonly appendOnly?: boolean;
  readonly uniqueOrder?: boolean;
  readonly uniqueKeys?: boolean;
  readonly assumptions?: readonly string[];
}

/** Roles of a catalog table. Only `annotated` roles count as assumptions in `checkCausal`. */
export interface TableRoles {
  readonly inferred: Roles;
  readonly annotated: Roles;
}

export interface RoleOverlay {
  readonly database: string;
  readonly table: string;
  readonly roles: Roles;
}

/** Ergonomic role overlay input accepted by `catalog(..., { roles })`, `Catalog.annotate()`, and `connect(..., { roles })` (decision 0191). */
export interface RoleOverlayInput {
  readonly database: string;
  readonly table: string;
  readonly roles: ScopedRoles<string>;
}

/** A role a verb could not preserve (L12). */
export interface RoleDrop {
  readonly role: keyof Roles;
  readonly column?: string;
  /** Index of the verb in the chain. */
  readonly verb: number;
  readonly reason: string;
}

/** Roles of any frame, derived from its plan and the catalog by the rules of §8.1. */
export interface FrameRoles {
  readonly roles: Roles;
  /** Which entries of `roles` rest only on inference. */
  readonly inferred: readonly (keyof Roles)[];
  readonly dropped: readonly RoleDrop[];
}

export interface CausalCheckOptions<Col extends string = string> {
  /** The decision time each row is checked against. Defaults to the frame's event time. */
  readonly asOf?: Col;
  /** Explicit system-recording cutoff column for `recordedAt` checks; defaults to left's `recordedAt`, else `asOf`. */
  readonly recordedAsOf?: Col;
  /** "sequence" rejects time-range frames, which include same-timestamp peers (S17). */
  readonly granularity?: "time" | "sequence";
  /**
   * Vintage policy when `recordedAt` is annotated (§8.2; decision 0159):
   * - `"strict"` (default): requires both `knownAt <= asOf` and `recordedAt <= recordedAsOf` (point-in-time).
   * - `"allowBackfill"`: enforces `knownAt <= asOf` while permitting historical backfills with later `recordedAt`, recorded in `assumptions` and `ledger()`.
   */
  readonly vintagePolicy?: "strict" | "allowBackfill";
  /**
   * Output columns explicitly permitted to read future rows (for example, hindsight targets,
   * oracle benchmarks, or counterfactual regret). Non-exempt columns, filters, group keys,
   * and row-filtering joins that depend on look-ahead remain violations. Recorded in `assumptions`
   * (decision 0099).
   */
  readonly allowLookahead?: readonly Col[];
}

export interface CausalFinding {
  readonly path: NodePath;
  /** Index of the verb in the chain. */
  readonly verb: number;
  readonly reason: string;
}

/**
 * The result of `checkCausal` (§8.2). A check against declared roles, not a
 * proof about the data. `ok` is false if `violations` is non-empty or if any
 * `opaque` node could affect the output.
 */
export interface CausalCertificate {
  readonly ok: boolean;
  readonly granularity: "time" | "sequence";
  /** Every declared or inferred role, `assumedLag`, `vintagePolicy`, and `allowLookahead` exemption the result relies on. */
  readonly assumptions: readonly string[];
  readonly violations: readonly CausalFinding[];
  /** Nodes the check could not see into: `fn.*`, `aggFn.*`, `sql`. */
  readonly opaque: readonly NodePath[];
  /** Human-readable summary of the check, including violations, opaque nodes, assumptions, and inferred-`eventTime` hints (decision 0191). */
  readonly text: string;
}

// ---- Laws on frames and the ledger (§8.3) -----------------------------------

/** Comparable bound stored in a canonical `Law` (`between`). */
export type LawBound = number | string;
/** Bound value accepted by `law.between()` (`Date`, `DateValue`, `InstantValue`, `DecimalValue`, and `bigint` serialize canonically to strings). */
export type LawBetweenInput = number | bigint | string | Date | DateValue | InstantValue | DecimalValue;
/** Member value stored in a canonical `law.in` IR node. */
export type LawMember = number | string | boolean;
/** Member value accepted by `law.in()` (`Date`, `DateValue`, `InstantValue`, `DecimalValue`, and `bigint` serialize canonically to strings). */
export type LawInInput = number | bigint | string | boolean | Date | DateValue | InstantValue | DecimalValue;

/** A statement about a frame's result. */
export type Law =
  | { readonly kind: "unique"; readonly keys: readonly Ident[] }
  | { readonly kind: "notNull"; readonly columns: readonly Ident[] }
  | {
      readonly kind: "causal";
      readonly granularity: "time" | "sequence";
      /** Output columns explicitly permitted to read future rows; canonically sorted without duplicates, omitted when empty (decision 0099). */
      readonly allowLookahead?: readonly Ident[];
      /** Explicit system-recording cutoff column for dual-clock verification (decision 0159). */
      readonly recordedAsOf?: Ident;
      /** Dual-clock vintage policy: omitted when `"strict"` (default), or `"allowBackfill"` (decision 0159). */
      readonly vintagePolicy?: "strict" | "allowBackfill";
    }
  | {
      readonly kind: "between";
      readonly column: Ident;
      readonly min?: LawBound;
      readonly max?: LawBound;
      readonly minExclusive?: boolean;
      readonly maxExclusive?: boolean;
    }
  | {
      readonly kind: "matches";
      readonly column: Ident;
      readonly pattern: string;
    }
  | {
      readonly kind: "in";
      readonly column: Ident;
      readonly values: readonly LawMember[];
    };

/**
 * How strongly a claim holds.
 *   proved    follows from the algebra and the types
 *   checked   a query verified it on this run's data
 *   assumed   declared by the user or an annotation; nothing verifies it
 *   opaque    rests on a node the compiler cannot see into
 */
export type Verdict = "proved" | "checked" | "assumed" | "opaque";

/** A law carried by a plan, with the weakest verdict its author accepts. */
export interface LawRequirement {
  readonly law: Law;
  readonly atLeast: "proved" | "checked" | "assumed";
}

export interface LawResult {
  readonly law: Law;
  readonly verdict: Verdict;
  /** Before execution: true for a law that a run-time query is still to check. */
  readonly pending?: true;
  readonly detail?: string;
}

export type LedgerSource =
  | "role"
  | "assumedLag"
  | "vintagePolicy"
  | "uniqueOrder"
  | "uniqueKeys"
  | "law"
  | "tieBreak"
  | "joinExpect"
  | "as"
  | "fn"
  | "aggFn"
  | "sql"
  | "model";

export interface LedgerEntry {
  readonly verdict: "checked" | "assumed" | "opaque";
  readonly source: LedgerSource;
  readonly what: string;
  readonly path?: NodePath;
  /** Index of the verb in the chain. */
  readonly verb?: number;
}

/**
 * Everything the compiler relied on without proof. With no entries and every
 * law proved, each guarantee in the spec applies to the result as stated.
 * Static-only assertions such as `typed<S>()` are erased, cannot change a
 * result, and are not entries (§3.1, §5.6).
 */
export interface Ledger {
  readonly laws: readonly LawResult[];
  readonly entries: readonly LedgerEntry[];
}

// ============================================================================
// 4. Plan: the canonical, serialisable form
// ============================================================================
//
// Rules (§3.1):
//   1. Structure and declarations only. Nothing derived: no schemas, types,
//      derived roles or hashes.
//   2. Order lives in arrays. No object is used as an ordered map.
//   3. Exact values are canonical text.
//   4. One spelling per value. Defaults are written out; `?` marks a field
//      that has no default.
//   5. No generated identifiers.
//   6. No lowering decisions.
//   7. Core nodes only. Sugar verbs and packs expand before a plan exists.
//   8. Every string that reaches SQL text is branded.

/** Where a node sits in a plan, for errors, the source map and certificates. */
export type NodePath = readonly (string | number)[];

export type Named<T> = readonly [name: Ident, value: T];

export interface SortKey {
  readonly expr: ExprNode;
  readonly dir: "asc" | "desc";
  /** Always explicit (S2). */
  readonly nulls: "first" | "last";
  readonly collate?: CollationName;
}

/** The closed set of reduction kernels (§5.3). Anything else is an `aggCall`. */
export type Kernel =
  | "count"
  | "sum"
  | "mean"
  | "min"
  | "max"
  | "nunique"
  | "std"
  | "var"
  | "cov"
  | "corr"
  | "quantile"
  | "wavg"
  | "first"
  | "last"
  | "argMax"
  | "argMin"
  | "ewm"
  | "rowNumber"
  | "rank"
  | "denseRank"
  | "ntile"
  | "percentRank"
  | "cumeDist"
  | "nthValue"
  | "groupArray"
  | "groupUniqArray"
  | "stringAgg"
  | "any"
  | "anyLast"
  | "quantiles"
  | "topK"
  | "windowFunnel";

/**
 * The closed set of built-in functions (§5.1): chdf's own names, as a user
 * writes them. A plan names a built-in by this name, never by the server
 * function that lowers it (§3.1 rule 6). Anything else is a `call`.
 */
export type Builtin =
  | "str.len"
  | "str.lower"
  | "str.upper"
  | "str.slice"
  | "str.contains"
  | "str.icontains"
  | "str.startsWith"
  | "str.endsWith"
  | "str.like"
  | "str.ilike"
  | "str.concat"
  | "str.concatWs"
  | "str.replace"
  | "str.replaceOne"
  | "str.trim"
  | "str.trimLeft"
  | "str.trimRight"
  | "str.split"
  | "str.match"
  | "str.extract"
  | "str.extractAll"
  | "str.replaceRegex"
  | "str.padLeft"
  | "str.padRight"
  | "str.position"
  | "bytes.len"
  | "bytes.slice"
  | "dt.floor"
  | "dt.floorDate"
  | "dt.diff"
  | "dt.year"
  | "dt.month"
  | "dt.day"
  | "dt.hour"
  | "dt.minute"
  | "dt.second"
  | "dt.dayOfWeek"
  | "dt.week"
  | "dt.quarter"
  | "dt.format"
  | "dt.parse"
  | "dt.toUnixTimestamp"
  | "arr.len"
  | "arr.at"
  | "arr.contains"
  | "arr.map"
  | "arr.filter"
  | "arr.exists"
  | "arr.all"
  | "arr.distinct"
  | "arr.sort"
  | "arr.flatten"
  | "arr.sum"
  | "arr.join"
  | "arr.reverse"
  | "arr.slice"
  | "arr.indexOf"
  | "arr.min"
  | "arr.max"
  | "map.values"
  | "map.contains"
  | "map.len"
  | "jsonPath"
  | "jsonHas"
  | "jsonKeys"
  | "tupleAt"
  | "tupleField"
  | "keys"
  | "plus"
  | "minus"
  | "lastDayOfMonth"
  | "isEndOfMonth"
  | "addMonths"
  | "addDays"
  | "startOfQuarter"
  | "startOfMonth"
  | "startOfYear"
  | "startOfWeek"
  | "endOfWeek"
  | "endOfQuarter"
  | "endOfYear"
  | "addYears"
  | "addWeeks"
  | "round"
  | "floor"
  | "ceil"
  | "sign"
  | "ln"
  | "log2"
  | "log10"
  | "exp"
  | "sqrt"
  | "erf"
  | "erfc"
  | "coalesce"
  | "greatest"
  | "least"
  | "nullIf"
  | "clamp"
  | "tryCast"
  | "unbrand";

/** Fixed elapsed-time or calendar unit for `dt.diff`. */
export type TimeDiffUnit = "ns" | "us" | "ms" | "s" | "m" | "h" | "d" | "w" | "mo" | "q" | "y";

/** Epoch timestamp precision unit for `dt.toUnixTimestamp`. */
export type UnixTimestampUnit = "s" | "ms" | "us" | "ns";

/** What a built-in takes that is not an expression. Each is written only where it is given. */
export interface BuiltinOptions {
  /** `dt.floor`, `dt.floorDate`: the step. */
  readonly every?: Duration;
  /** `dt.floor`, `dt.parse`, `dt.format`, `dt.diff` (calendar units), zoned date/time part extractors, and timestamp calendar helpers. */
  readonly tz?: TzName;
  /** `plus` and `minus`. */
  readonly length?: Duration;
  /** `dt.diff`: elapsed-time or calendar unit; `dt.toUnixTimestamp`: `"s" | "ms" | "us" | "ns"`. */
  readonly unit?: TimeDiffUnit;
  /** `round`: decimal places (integer in [-30, 30]; omitted when 0). */
  readonly decimals?: number;
  /** `jsonPath`, `jsonHas`, `jsonKeys`: dot-separated identifier path (L8-validated). */
  readonly path?: string;
  /** `jsonPath`, `dt.parse`, `tryCast`: target ClickHouse type string (L8-validated). */
  readonly type?: TypeText;
  /** `tupleAt`: 1-based positional element index. */
  readonly index?: number;
  /** `tupleField`: named tuple element identifier (L8-validated). */
  readonly field?: Ident;
  /** `arr.sort`: sort direction (`"desc"`; omitted when `"asc"`). */
  readonly dir?: "asc" | "desc";
  /** `dt.parse`: explicit format string. */
  readonly format?: string;
}

/** ClickHouse `windowFunnel` matching mode (decision 0193). */
export type WindowFunnelMode = "strict_deduplication" | "strict_order" | "strict_increase" | "strict_once";

export interface KernelOptions {
  /** Opt into the approximate variant (S11). */
  readonly approx?: true;
  /** `std`, `var`, `cov` (S12). */
  readonly ddof?: 0 | 1;
  /** `quantile`: the level, in [0, 1]. */
  readonly p?: CanonicalText;
  /** `quantiles`: non-empty list of quantile levels, each in [0, 1] (decision 0193). */
  readonly ps?: readonly CanonicalText[];
  /** `sum`: NULL below this many values (S4). */
  readonly minCount?: number;
  /** `ewm`. */
  readonly halflife?: FixedDuration | { readonly rows: number };
  /** `ntile`, `nthValue`, `topK`: positive integer bucket count, 1-based position, or k. */
  readonly n?: number;
  /** `topK`: optional ClickHouse Space-Saving load factor (>= 1, decision 0193). */
  readonly loadFactor?: number;
  /** `stringAgg`: separator string placed between non-NULL elements. */
  readonly sep?: string;
  /** `windowFunnel`: sliding funnel window (fixed duration for temporal timestamps or non-negative integer units, decision 0193). */
  readonly window?: FixedDuration | number;
  /** `windowFunnel`: optional ClickHouse matching mode (omitted for default mode, decision 0193). */
  readonly mode?: WindowFunnelMode;
  /** `first`, `last`, `ewm`, `rowNumber`, `ntile`, `nthValue`: must be total within the group (L7). `rank`, `denseRank`, `percentRank`, `cumeDist`: rank tie order. */
  readonly orderBy?: readonly SortKey[];
}

export type BinaryOp =
  | "ADD"
  | "SUB"
  | "MUL"
  | "DIV"
  | "INT_DIV_OR_NULL"
  | "MOD_OR_NULL"
  | "POW"
  | "EQ"
  | "EQ_NULL_SAFE"
  | "NEQ"
  | "LT"
  | "LTE"
  | "GT"
  | "GTE"
  | "AND"
  | "OR";

export type UnaryOp = "NOT" | "NEG" | "ABS" | "IS_NULL" | "IS_NAN" | "NAN_TO_NULL" | "IS_FINITE" | "IS_INFINITE" | "FINITE_OR_NULL";

/**
 * Half-even and floor are absent on purpose: the guard-digit lowering cannot
 * produce them (S13, O-14).
 */
export type DecimalRounding = "half_away_from_zero" | "truncate";

/** Which rows a composite reduction sees (S21). */
export type Support = "joint" | "perLeaf";

export type WindowScope =
  | {
      readonly kind: "roll";
      readonly by: readonly ExprNode[];
      readonly frame:
        | {
            /** Covers `(t - length, t + following]` when `closed` is `"right"` or `[t - length, t + following]` when `"both"` (`[t, t + following]` when `length` is 0, S17, decision 0193). Includes same-time peers. */
            readonly kind: "time";
            readonly on: ExprNode;
            readonly length: FixedDuration;
            /** Optional forward-looking window extension (> 0; flagged as lookahead by `checkCausal`, decision 0193). */
            readonly following?: FixedDuration;
            readonly closed: "right" | "both";
          }
        | {
            readonly kind: "rows";
            readonly orderBy: readonly SortKey[];
            /** Preceding row count plus current row (`n - 1` rows preceding; `n >= 1`). */
            readonly n: number;
            /** Optional forward-looking row count (`>= 1`; flagged as lookahead by `checkCausal`, decision 0193). */
            readonly following?: number;
          };
      readonly minPeriods: number;
      readonly support: Support;
    }
  | { readonly kind: "cum"; readonly by: readonly ExprNode[]; readonly orderBy: readonly SortKey[]; readonly support: Support }
  | { readonly kind: "over"; readonly by: readonly ExprNode[]; readonly support: Support };

export type ExprNode =
  /** Resolved by name in the frame where it is used. `side` exists only inside a join. */
  | { readonly kind: "col"; readonly name: Ident; readonly side?: "left" | "right" }
  /**
   * A placeholder a sealed or shared query leaves for the caller. Without
   * `type` it takes the type of the column it is compared with, resolved in
   * pass 1 (S25). For an instant that is the column's precision in UTC,
   * `DateTime('UTC')` or `DateTime64(p, 'UTC')`, whatever zone the column
   * names, or none: an instant is sent as text in UTC (S15), and a `type`
   * that names another zone is sent the same way. `many` marks a list, as in
   * `isIn(param(...))`. `optional` marks a parameter that may be omitted:
   * each criterion that mentions it is then removed from its `and`, `or` or
   * `not` (S26).
   */
  | {
      readonly kind: "param";
      readonly name: ParamName;
      readonly type?: TypeText;
      readonly many?: true;
      readonly optional?: true;
    }
  | { readonly kind: "lit"; readonly type: TypeText; readonly value: LiteralValue }
  /**
   * "Now" minus `back`, snapped to the plan's grid and bound at execution
   * (§11.3). `back` may be of no length, which is now: the upper bound
   * `last` writes. Every other fixed length in a plan is more than zero, and
   * `ago()` refuses a length of zero as every length a user writes is
   * refused; `loadPlan` reads `ns` of `"0"` here and nowhere else. With
   * `date`, it is a `Date32`: the first calendar date in that zone that
   * begins at or after the instant, which is what `last` on a `Date` compares
   * with, a date standing for the instant it begins at (decision 0069).
   */
  | { readonly kind: "relativeTime"; readonly back: FixedDuration; readonly date?: TzName }
  | { readonly kind: "unary"; readonly op: UnaryOp; readonly arg: ExprNode }
  | { readonly kind: "bin"; readonly op: BinaryOp; readonly lhs: ExprNode; readonly rhs: ExprNode }
  | {
      readonly kind: "decimalDiv";
      readonly num: ExprNode;
      readonly den: ExprNode;
      readonly scale: number;
      readonly rounding: DecimalRounding;
    }
  | { readonly kind: "cast"; readonly arg: ExprNode; readonly to: TypeText }
  /** A stated type for an expression the client cannot type: `.as(type)`. No conversion. Always a ledger entry (§8.3). */
  | { readonly kind: "as"; readonly arg: ExprNode; readonly type: TypeText }
  | {
      readonly kind: "case";
      readonly branches: readonly (readonly [when: ExprNode, then: ExprNode])[];
      readonly otherwise: ExprNode | null;
    }
  | { readonly kind: "in"; readonly arg: ExprNode; readonly values: readonly ExprNode[] }
  /** Map element access. */
  | { readonly kind: "at"; readonly base: ExprNode; readonly key: ExprNode }
  /** A server function. Opaque to roles and causality unless the client's type table knows it. */
  | { readonly kind: "call"; readonly fn: FnName; readonly params: readonly ExprNode[]; readonly args: readonly ExprNode[] }
  /**
   * A built-in, by chdf's name (§5.1). `args` holds the receiver, then every
   * argument that is a value or an expression, in the order written; a
   * JavaScript value is a `lit`. An argument left out is left out.
   */
  | { readonly kind: "builtin"; readonly name: Builtin; readonly args: readonly ExprNode[]; readonly options: BuiltinOptions }
  /**
   * A ClickHouse dictionary lookup (`dictGet` / `dictGetOrNull` / `dictGetOrDefault`, O-20, decision 0111).
   * Safe in `loadPlan` safe mode (L11), non-opaque to roles and causality, and validated offline against
   * `CatalogSnapshot.dictionaries` in Pass 1 (`dictionary` is `"database.name"` or unambiguous `"name"`).
   */
  | {
      readonly kind: "dictGet";
      readonly dictionary: string;
      readonly attribute: Ident;
      readonly keys: readonly ExprNode[];
      readonly default?: ExprNode;
      readonly orNull?: true;
    }
  /**
   * Lets `arr.map`, `arr.filter` and a `call` take a function, so a solver
   * needs no node of its own. A variable is named by its level: `v` and the
   * number of lambda variables already in scope where it is bound (§3.1 rule 5).
   */
  | { readonly kind: "lambda"; readonly params: readonly ParamName[]; readonly body: ExprNode }
  /** A variable of a lambda this node is inside. */
  | { readonly kind: "var"; readonly name: ParamName }
  | {
      readonly kind: "agg";
      readonly kernel: Kernel;
      readonly args: readonly ExprNode[];
      readonly options: KernelOptions;
      readonly where: ExprNode | null;
      readonly distinct: boolean;
    }
  /** A server aggregate outside the kernel set. Always opaque. */
  | { readonly kind: "aggCall"; readonly fn: FnName; readonly params: readonly ExprNode[]; readonly args: readonly ExprNode[] }
  /** A scope over a reduction or a composite of reductions. */
  | { readonly kind: "window"; readonly body: ExprNode; readonly scope: WindowScope }
  /** `n` rows back when positive; forward when negative, which `checkCausal` reports. */
  | { readonly kind: "shift"; readonly arg: ExprNode; readonly n: number; readonly by: readonly ExprNode[]; readonly orderBy: readonly SortKey[] }
  /** The `sql` template: raw text interleaved with expressions. Always opaque. */
  | { readonly kind: "raw"; readonly parts: readonly (RawSql | ExprNode)[] }
  /** An uncorrelated scalar subquery proved to return at most one row (§5.1). */
  | { readonly kind: "subquery"; readonly plan: PlanNode }
  /** An uncorrelated single-column semi-subquery membership test (`col.isIn(frame)`, §5.1, decision 0177). */
  | { readonly kind: "inSubquery"; readonly arg: ExprNode; readonly plan: PlanNode }
  /** Closed L9-safe geospatial, H3, geohash, WKT/WKB, or MVT expression op (`geo.*`, decision 0258). */
  | { readonly kind: "geo"; readonly op: GeoOp; readonly args: readonly ExprNode[] };

export type GeoOp =
  | "point"
  | "lon"
  | "lat"
  | "toH3"
  | "h3IsValid"
  | "h3Res"
  | "h3Parent"
  | "h3Children"
  | "h3KRing"
  | "h3Distance"
  | "h3AreaM2"
  | "h3ToGeo"
  | "h3ToBoundary"
  | "h3IsPentagon"
  | "h3Line"
  | "h3PointDistM"
  | "h3ToString"
  | "stringToH3"
  | "h3PolygonToCells"
  | "geohashEncode"
  | "geohashDecode"
  | "geohashesInBox"
  | "distanceM"
  | "greatCircleM"
  | "greatCircleAngle"
  | "haversineM"
  | "pointInPolygon"
  | "polygonAreaCartesian"
  | "polygonsIntersectionCartesian"
  | "polygonsUnionCartesian"
  | "wkb"
  | "wkt"
  | "readWktPoint"
  | "readWktRing"
  | "readWktLineString"
  | "readWktPolygon"
  | "readWktMultiPolygon"
  | "readWkbPoint"
  | "readWkbRing"
  | "readWkbLineString"
  | "readWkbPolygon"
  | "readWkbMultiPolygon"
  | "mvtBbox"
  | "mvtEncodeGeom";

export interface Bucket {
  readonly on: ExprNode;
  readonly every: Duration;
  /** Required for day-or-coarser steps unless the column has a zone (S15). */
  readonly tz?: TzName;
  /** Buckets are left-closed and right-open in both cases (S16). */
  readonly label: "left" | "right";
  readonly fill: {
    readonly policy: "none" | "locf" | "zero" | "linear";
    readonly stalenessCap?: FixedDuration;
  };
}

export type JoinCardinality = "1:1" | "m:1" | "1:m" | "m:m";

/** ClickHouse table-scan `SAMPLE k [OFFSET offset]` specification (decision 0193). */
export interface SampleSpec {
  /** Fractional sample rate in `(0, 1]` or approximate row count (safe integer `> 1`). */
  readonly k: number;
  /** Optional deterministic offset (`(0, 1)` for fractional `k <= 1`; `(0, 1)` or positive safe integer for `k > 1`; omitted when 0). */
  readonly offset?: number;
}

export type PlanNode =
  | { readonly kind: "scan"; readonly database: Ident; readonly table: Ident; readonly final: boolean; readonly sample?: SampleSpec }
  | { readonly kind: "view"; readonly database: Ident; readonly name: Ident; readonly args: readonly (readonly [ParamName, ExprNode])[] }
  /** A client-side table. Its rows are a parameter, so the plan hash alone is never a cache key (§11.2). */
  | { readonly kind: "inline"; readonly param: ParamName; readonly columns: readonly (readonly [Ident, TypeText])[] }
  /** `chdf.query(sql`...`)`. Always opaque. */
  | { readonly kind: "rawQuery"; readonly parts: readonly (RawSql | ExprNode)[] }
  /** No clause is named. `WHERE`, `HAVING` or a new stage is the compiler's choice. */
  | { readonly kind: "filter"; readonly source: PlanNode; readonly predicates: readonly ExprNode[] }
  | { readonly kind: "project"; readonly source: PlanNode; readonly mode: "select" | "assign"; readonly exprs: readonly Named<ExprNode>[] }
  | { readonly kind: "drop"; readonly source: PlanNode; readonly names: readonly Ident[] }
  | { readonly kind: "rename"; readonly source: PlanNode; readonly pairs: readonly (readonly [from: Ident, to: Ident])[] }
  | {
      readonly kind: "aggregate";
      readonly source: PlanNode;
      readonly keys: readonly Named<ExprNode>[];
      readonly bucket: Bucket | null;
      readonly measures: readonly Named<ExprNode>[];
      /** NULL keys form a group unless this is set (S5). */
      readonly dropNullKeys: boolean;
      /** Optional ClickHouse `WITH ROLLUP` or `WITH CUBE` grouping modifier (absent for standard GROUP BY, decision 0193). */
      readonly modifier?: "rollup" | "cube";
    }
  | { readonly kind: "distinct"; readonly source: PlanNode }
  | { readonly kind: "sort"; readonly source: PlanNode; readonly keys: readonly SortKey[] }
  | { readonly kind: "limit"; readonly source: PlanNode; readonly n: number; readonly offset: number }
  | { readonly kind: "limitBy"; readonly source: PlanNode; readonly n: number; readonly offset: number; readonly by: readonly Ident[] }
  | {
      readonly kind: "join";
      readonly how: "inner" | "left" | "full" | "semi" | "anti" | "cross";
      readonly left: PlanNode;
      readonly right: PlanNode;
      /** Equality on same-named columns; keys merge in the output (S9). */
      readonly on: readonly Ident[];
      readonly where: readonly ExprNode[];
      readonly nullsEqual: boolean;
      readonly expect: JoinCardinality;
      readonly validate: boolean;
      readonly rightSuffix: string;
      /**
       * `knownAt: "later"` (§8.1): the `knownAt` columns of the two sides, which an inner or a left join writes the later of into
       * the left side's column. Absent where the join does not say so (decision 0062).
       */
      readonly knownAt?: readonly [left: Ident, right: Ident];
      /**
       * `recordedAt: "later"` (§8.1): the `recordedAt` columns of the two sides, which an inner or a left join writes the later of into
       * the left side's column. Absent where the join does not say so (decision 0159).
       */
      readonly recordedAt?: readonly [left: Ident, right: Ident];
    }
  | {
      readonly kind: "asofJoin";
      readonly how: "left" | "inner";
      readonly left: PlanNode;
      readonly right: PlanNode;
      readonly on: readonly Ident[];
      readonly time: readonly [left: Ident, right: Ident];
      /** "forward" looks ahead and is reported by `checkCausal`. */
      readonly direction: "backward" | "forward";
      readonly allowExact: boolean;
      readonly tolerance: FixedDuration | null;
      /** Orders right rows that share keys and time. "unique" asserts there are none (S20). */
      readonly tieBreak: readonly SortKey[] | "unique";
      /** Classifies each row as valid, invalid or unmatched after the latest right row is chosen. */
      readonly validate: { readonly valid: ExprNode; readonly statusAs: Ident } | null;
      /** Optional recording-time guard (`right[rRec] <= left[lRec]` or static/param `cutoff`) (decision 0159). */
      readonly recordedAt?:
        | { readonly left: Ident; readonly right: Ident; readonly allowExact: boolean }
        | { readonly right: Ident; readonly cutoff: ExprNode; readonly allowExact: boolean };
      readonly rightSuffix: string;
    }
  | { readonly kind: "union"; readonly inputs: readonly PlanNode[]; readonly byName?: true; readonly allowMissing?: boolean }
  | { readonly kind: "latestBy"; readonly source: PlanNode; readonly key: readonly ExprNode[]; readonly orderBy: readonly SortKey[] }
  /** Expands an `Array(T)` column into one row per element (`ARRAY JOIN`; `outer: true` keeps empty-array rows, decision 0139). */
  | { readonly kind: "explode"; readonly source: PlanNode; readonly column: Ident; readonly as: Ident; readonly outer: boolean }
  /** Unpivots wide columns into long `(nameAs, valueAs)` rows via parallel `ARRAY JOIN` (decision 0193). */
  | { readonly kind: "unpivot"; readonly source: PlanNode; readonly columns: readonly Ident[]; readonly nameAs: Ident; readonly valueAs: Ident }
  /** Roles declared for the frame from this point on: `withRoles` (§4.3, §8). `loadPlan` checks every column name in them. */
  | { readonly kind: "annotate"; readonly source: PlanNode; readonly roles: Roles }
  /** Laws stated about the frame at this point: `expect` (§8.3). Sorted in canonical form; adjacent `expect` nodes merge. */
  | { readonly kind: "expect"; readonly source: PlanNode; readonly laws: readonly LawRequirement[] };

/**
 * The canonical plan. It has no hash field: `planHash` is always computed
 * locally and never read from a received plan. Stated laws, roles and types
 * are nodes of `root`. Bindings and execution options (a cache TTL, a budget,
 * a codec) travel beside a plan, never in it (§3.1).
 */
export interface Plan {
  readonly irVersion: string;
  readonly root: PlanNode;
  /** Grid that `relativeTime` snaps to. Absent means no quantisation (§11.3). In the plan because it changes which rows a relative time selects. */
  readonly quantize?: FixedDuration;
}

export interface LoadOptions {
  /**
   * "safe" refuses `raw`, `rawQuery`, and any `call` or `aggCall` outside
   * `allowFunctions`. It is the only mode for a plan that arrived from a
   * URL, a file or a message (L11).
   */
  readonly mode: "trusted" | "safe";
  readonly allowFunctions?: readonly string[];
  /** A plan over either limit is `E-IR` (L13). */
  readonly maxNodes?: number;
  readonly maxDepth?: number;
}

/** Validates untrusted JSON against the closed node set and brands its strings. Throws `E-IR`. Never executes. */
export declare function loadPlan(json: unknown, options: LoadOptions): Plan;

/** UTF-8 JSON with sorted object keys. The same plan always yields the same bytes. */
export declare function canonicalize(plan: Plan): string;

/**
 * A Merkle hash: each node's hash comes from its own canonical fields and its
 * children's hashes, and is memoised per node, so adding a verb costs one
 * hash. Synchronous, 128 bits, and fixed by the IR version (§3.1). It is a
 * fingerprint, not proof of equality: subplans are merged and cache entries
 * matched only after their canonical forms compare equal. Not a cache key by
 * itself (§11.2).
 */
export declare function planHash(plan: Plan): string;

/** Roles of a plan's output, by the propagation rules of §8.1. */
export declare function rolesOf(plan: Plan, catalog: CatalogSnapshotInput): FrameRoles;

// ============================================================================
// 5. Static types of the builder
// ============================================================================
//
// A deliberately small lattice. `LowCardinality` is erased: it changes
// storage, not values. Types outside §6.1 are `TOpaque`.

export interface TBool { readonly t: "bool" }

export interface TInt<W extends IntWidth = IntWidth, Signed extends boolean = boolean, Hint extends number = number> {
  readonly t: "int";
  readonly width: W;
  readonly signed: Signed;
  /** Suggested numeric values for editor autocomplete (e.g. HTTP/status codes). Never restricts values (decision 0119). */
  readonly hint?: Hint;
}

export interface TFloat { readonly t: "float" }
export interface TDecimal { readonly t: "decimal" }

/**
 * `Hint` lists suggested values, from a declared or observed list (§4.2). An
 * editor completes them and every string is still accepted. `Brand` carries a
 * nominal identifier scheme (`""` when unbranded, `"*"` for concordance bridge
 * columns) so mismatched ID columns fail at TypeScript compile time (§8.1).
 */
export interface TStr<Hint extends string = string, Brand extends string = ""> {
  readonly t: "string";
  readonly hint?: Hint;
  readonly brand: Brand;
}

/** A server Enum. Always closed: a label outside `L` does not compile (S25). */
export interface TEnum<L extends string = string> {
  readonly t: "enum";
  readonly labels: L;
}

export interface TDate { readonly t: "date" }
/** `DateTime` and `DateTime64` at any precision. */
export interface TTime { readonly t: "time" }
export interface TUuid { readonly t: "uuid" }
export interface TIp { readonly t: "ip" }

export interface TArray<E extends ValidType = ValidType, ENull extends boolean = boolean> {
  readonly t: "array";
  readonly item: E;
  readonly itemNullable: ENull;
}

export interface TMap<MK extends ValidType = ValidType, MV extends ValidType = ValidType, MVNull extends boolean = false> {
  readonly t: "map";
  readonly key: MK;
  readonly value: MV;
  readonly valueNullable: MVNull;
}

type AnyMap = TMap<ValidType, ValidType, boolean>;

/** ClickHouse native `JSON` semi-structured object column (decision 0139). */
export interface TJson { readonly t: "json" }

/** ClickHouse `Tuple(...)` composite column with typed positional and optional named elements (decisions 0139, 0179). */
export interface TTuple<
  Items extends readonly ColType[] = readonly ColType[],
  Fields extends Readonly<Record<string, ColType>> = Readonly<Record<never, never>>,
> {
  readonly t: "tuple";
  readonly items: Items;
  readonly fields?: Fields;
}

/** ClickHouse native geospatial column (`Point`, `Ring`, `LineString`, `MultiPoint`, `MultiLineString`, `Polygon`, `MultiPolygon`, `Geometry`; decision 0258). */
export interface TGeo<G extends GeoKind = GeoKind> {
  readonly t: "geo";
  readonly geo: G;
}

/**
 * Branded Uber H3 spatial cell index stored as ClickHouse `UInt64` (scheme `"h3"`, decision 0258).
 * Excluded from `NumT` so H3 cell indices cannot be silently added, summed, or mixed with plain integers or counts.
 */
export interface TH3Index {
  readonly t: "h3";
}

export interface TOpaque { readonly t: "opaque" }

/** The type of a column whose schema is not known statically. Every operator is offered; checks happen at compile. */
export interface TAny { readonly t: "any" }

/** A type error found statically. A value of this type has no operators and no verb accepts it. */
export interface TInvalid<Message extends string = string> {
  readonly t: "invalid";
  readonly message: Message;
}

export type ValidType =
  | TBool
  | TInt
  | TFloat
  | TDecimal
  | TStr<string, string>
  | TEnum
  | TDate
  | TTime
  | TUuid
  | TIp
  | TArray
  | TMap<ValidType, ValidType, boolean>
  | TJson
  | TTuple
  | TGeo
  | TH3Index
  | TOpaque
  | TAny;

export type DType = ValidType | TInvalid;

type NumT = TInt | TFloat | TDecimal;
type NumLike = NumT | TAny;

/** Nullability of a result that is NULL when either input is. Unknown stays unknown, which keeps `Expr<T, false>` assignable to `Expr<T, boolean>`. */
export type Or<A extends boolean, B extends boolean> = A extends true ? true : B;

// ---- Integer promotion, as the server documents it --------------------------
//
// Up to 32 bits the result is the next size after the wider operand. From 64
// bits it is the wider operand's size. It is signed if either operand is, and
// subtraction is always signed.

type Promote = { 8: 16; 16: 32; 32: 64; 64: 64; 128: 128; 256: 256 };
type NextWidth = { 8: 16; 16: 32; 32: 64; 64: 128; 128: 256; 256: 256 };

type WiderOf<A extends IntWidth, B extends IntWidth> =
  256 extends A | B ? 256 :
  128 extends A | B ? 128 :
  64 extends A | B ? 64 :
  32 extends A | B ? 32 :
  16 extends A | B ? 16 : 8;

type EitherSigned<A extends boolean, B extends boolean> = [A, B] extends [false, false] ? false : true;
type IsWide<W extends IntWidth> = W extends 64 | 128 | 256 ? true : false;

/** An unsigned operand of 64 bits or more beside a signed one cannot be represented (S14). */
type WideUnsignedMix<WA extends IntWidth, SA extends boolean, WB extends IntWidth, SB extends boolean> =
  [SA, SB] extends [false, true] ? IsWide<WA> :
  [SA, SB] extends [true, false] ? IsWide<WB> : false;

type MixedSignMessage = "E-TYPE: an unsigned operand of 64 bits or more beside a signed one; cast one side (S14)";

export type ArithOp = "add" | "sub" | "mul";

type IntArith<Op extends ArithOp, A extends TInt, B extends TInt> =
  A extends TInt<infer WA, infer SA>
    ? B extends TInt<infer WB, infer SB>
      ? IntWidth extends WA
        ? TInt
        : IntWidth extends WB
          ? TInt
          : WideUnsignedMix<WA, SA, WB, SB> extends true
            ? TInvalid<MixedSignMessage>
            : TInt<Promote[WiderOf<WA, WB>], Op extends "sub" ? true : EitherSigned<SA, SB>>
      : never
    : never;

/** Result type of `+`, `-` and `*`. A decimal beside a float gives a float **[HYP M1]**. */
export type Arith<Op extends ArithOp, A extends NumLike, B extends NumLike> =
  [A] extends [TAny] ? TAny :
  [B] extends [TAny] ? TAny :
  A extends TFloat ? TFloat :
  B extends TFloat ? TFloat :
  A extends TDecimal ? TDecimal :
  B extends TDecimal ? TDecimal :
  A extends TInt ? (B extends TInt ? IntArith<Op, A, B> : never) : never;

/** Result type of `/` (S13, S14): `Float64`, or a decimal when either side is one and neither is a float. */
export type Quotient<A extends NumLike, B extends NumLike> =
  [A] extends [TAny] ? TAny :
  [B] extends [TAny] ? TAny :
  A extends TFloat ? TFloat :
  B extends TFloat ? TFloat :
  A extends TDecimal ? TDecimal :
  B extends TDecimal ? TDecimal : TFloat;

/** A decimal quotient is NULL for a zero divisor; a float quotient is not. */
type QuotientNull<Q extends DType, N extends boolean> =
  [Q] extends [TAny] ? boolean :
  Q extends TDecimal ? true : N;

/** Always signed, and the next width for an unsigned input (O-17, decisions/0026). */
type Negated<T extends NumLike> =
  T extends TInt<infer W, infer S>
    ? IntWidth extends W
      ? TInt<IntWidth, true>
      : [S] extends [true]
        ? TInt<W, true>
        : [S] extends [false]
          ? TInt<NextWidth[W], true>
          : TInt<IntWidth, true>
    : T;

type Absolute<T extends NumLike> = T extends TInt<infer W, boolean> ? TInt<W, false> : T;
type Widened<T extends NumLike> = T extends TInt<infer W, infer S> ? TInt<NextWidth[W], S> : T;

/** `floordiv` and `mod` keep the dividend's type (O-17, decisions/0037). */
type FloorQuotient<T extends NumLike> = T extends TInt<infer W, infer S> ? TInt<W, S> : T;
type Remainder<T extends NumLike> = T;
/** The divisor of `floordiv` and `mod`: the dividend's own type for an integer, any number for a float or a decimal. */
type Divisor<T extends NumLike> = T extends TInt ? T : NumLike;

/** `sum` of integers is 64-bit, or the input width when that is wider. */
export type SumOf<T extends ValidType> =
  T extends TInt<infer W, infer S> ? TInt<WiderOf<W, 64>, S> : T;

/** Statistical kernels return `Float64`. */
export type FloatOf<T extends ValidType> = [T] extends [TAny] ? TAny : TFloat;

/** `mean` and `wavg` stay decimal for decimals (S13): a quotient of exact sums, at the value's places. */
export type MeanOf<T extends ValidType> =
  [T] extends [TAny] ? TAny :
  T extends TDecimal ? TDecimal : TFloat;

// ---- JavaScript values (§6.3, L5) -------------------------------------------

export interface DecimalValue {
  readonly unscaled: bigint;
  readonly scale: number;
  /** Exact decimal text, never through a float. */
  toString(): string;
  /** Canonical exact decimal string for `JSON.stringify` (L4). */
  toJSON(key?: string): string;
  /** Lossy conversion to IEEE-754 `number` for charting and UI interop. */
  toNumber(): number;
  /** Fixed-scale exact string formatting (rounds half away from zero on `bigint`). */
  toFixed(digits?: number): string;
}

export interface InstantValue {
  /** Ticks since the epoch at `precision` digits of a second. */
  readonly ticks: bigint;
  readonly precision: DateTimePrecision;
  readonly tz?: string;
  /** Milliseconds since the Unix epoch (floored toward `-Infinity` to whole milliseconds). */
  readonly epochMs: number;
  toISOString(): string;
  /** Millisecond-precision `Date` for JS interop. */
  toDate(): Date;
  /** Canonical UTC ISO-8601 string for `JSON.stringify`. */
  toJSON(key?: string): string;
}

export interface DateValue {
  /** Days since the epoch. */
  readonly days: number;
  /** Milliseconds at `00:00:00.000Z` of this UTC calendar date. */
  readonly epochMs: number;
  toISOString(): string;
  /** UTC midnight `Date` (`YYYY-MM-DDT00:00:00.000Z`). */
  toDate(): Date;
  /** Canonical `YYYY-MM-DD` string for `JSON.stringify`. */
  toJSON(key?: string): string;
}

/** A string type that completes `H` in an editor and accepts any string. Plain `string` when there is no hint. */
export type Suggest<H extends string> = string extends H ? string : H | (string & {});

/** A number type that completes `H` in an editor and accepts any number. Plain `number` when there is no hint (decision 0119). */
export type SuggestNum<H extends number> = number extends H ? number : H | (number & {});

type GeoJs<G extends GeoKind> =
  G extends "Point" ? GeoPoint :
  G extends "Ring" ? GeoRing :
  G extends "LineString" ? GeoLineString :
  G extends "MultiPoint" ? GeoMultiPoint :
  G extends "MultiLineString" ? GeoMultiLineString :
  G extends "Polygon" ? GeoPolygon :
  G extends "MultiPolygon" ? GeoMultiPolygon :
  GeoGeometryValue | null;

export type Js<T extends ValidType> =
  [T] extends [TAny] ? unknown :
  T extends TBool ? boolean :
  T extends TInt<infer W, boolean, infer H> ? (W extends 8 | 16 | 32 ? SuggestNum<H> : bigint) :
  T extends TFloat ? number :
  T extends TDecimal ? DecimalValue :
  T extends TStr<infer H, string> ? Suggest<H> :
  T extends TEnum<infer L> ? L :
  T extends TDate ? DateValue :
  T extends TTime ? InstantValue :
  T extends TUuid | TIp ? string :
  T extends TArray<infer E, infer EN> ? readonly JsOf<ColType<E, EN>>[] :
  T extends TMap<infer MK, infer MV, infer MVN> ? ReadonlyMap<Js<MK>, JsOf<ColType<MV, MVN>>> :
  T extends TJson ? string :
  T extends TTuple<infer Items>
    ? readonly ColType[] extends Items
      ? readonly unknown[]
      : { readonly [K in keyof Items]: Items[K] extends ColType<infer E, infer EN> ? Js<E> | (EN extends true ? null : never) : unknown }
    :
  T extends TGeo<infer G> ? GeoJs<G> :
  T extends TH3Index ? bigint :
  T extends TOpaque ? string : never;

export type JsOf<C extends ColType> = Js<C["dtype"]> | (C["nullable"] extends true ? null : never);

/**
 * A JavaScript value accepted beside a column of type `T` (S23, decided
 * strict). It binds as a parameter with the column's own type and never
 * changes the static result type.
 *
 * Static vs. plan-compile boundary: wrong categories (such as a `string`
 * beside an integer column) fail in TypeScript (`tsc`). Because TypeScript's
 * `number` covers both integers and fractions, fractional numbers beside an
 * integer or decimal column (e.g. `qty.mul(1.5)`) and out-of-range literals
 * pass `tsc` and raise `E-TYPE` at plan compile time (`.sql()`). Write
 * `lit(value, type)` or cast the column when promotion is intended.
 */
type MapStringKey = TStr<string, string> | TEnum | TUuid | TIp | TDate | TTime | TDecimal;

type LitElem<E extends ValidType, EN extends boolean> =
  [ValidType] extends [E]
    ? unknown
    : EN extends true ? Lit<E> | null : Lit<E>;

export type Lit<T extends ValidType> =
  [T] extends [TAny] ? number | bigint | string | boolean | Date | DateValue | InstantValue | DecimalValue :
  T extends TInt<IntWidth, boolean, infer H> ? SuggestNum<H> | bigint :
  T extends TFloat ? number :
  T extends TDecimal ? number | bigint | string | DecimalValue :
  T extends TBool ? boolean :
  T extends TStr<infer H, string> ? Suggest<H> :
  T extends TEnum<infer L> ? L :
  T extends TDate ? string | Date | DateValue :
  T extends TTime ? string | Date | InstantValue :
  T extends TUuid | TIp ? string :
  T extends TArray<infer E, infer EN> ? readonly LitElem<E, EN>[] :
  T extends TMap<infer MK, infer MV, infer MVN> ?
    [ValidType] extends [MK]
      ? ReadonlyMap<unknown, unknown> | { readonly [key: string]: unknown }
      : | ReadonlyMap<Lit<MK>, LitElem<MV, MVN>>
        | (MK extends MapStringKey ? { readonly [key: string]: LitElem<MV, MVN> } : never) :
  T extends TTuple<infer Items, infer Fields> ?
    [keyof Fields] extends [never]
      ? readonly ColType[] extends Items
        ? readonly unknown[]
        : { readonly [K in keyof Items]: Items[K] extends ColType<infer E, infer EN> ? LitElem<E, EN> : unknown }
      : | { readonly [K in keyof Fields]: Fields[K] extends ColType<infer E, infer EN> ? LitElem<E, EN> : unknown }
        | readonly unknown[] :
  T extends TGeo<infer G> ? (G extends "Geometry" ? GeoGeometryValue | null : GeoJs<G>) :
  T extends TH3Index ? bigint :
  never;

type BrandPeer<B extends string, WithEnum extends ValidType> =
  string extends B
    ? TStr<string, string> | WithEnum | TAny
    : "" extends B
      ? TStr | TStr<string, "*"> | WithEnum | TAny
      : "*" extends B
        ? TStr<string, string> | WithEnum | TAny
        : TStr<string, B> | TStr<string, "*"> | TAny;

/**
 * Types that may be compared with `T`. An integer compares with every number; a decimal compares with integers and
 * decimals, and a float with integers and floats: a decimal and a float do not compare, and one side is cast (S27).
 * A `Date` and a `DateTime` do not compare either: which instant a date begins at needs a zone (S27).
 * Branded `TStr` columns only compare with the exact same brand or concordance `"*"` columns (§8.1).
 */
export type Peer<T extends ValidType> =
  [T] extends [TAny] ? ValidType :
  T extends TInt ? NumLike :
  T extends TFloat ? TInt | TFloat | TAny :
  T extends TDecimal ? TInt | TDecimal | TAny :
  T extends TStr<string, infer B> ? BrandPeer<B, TEnum> :
  T extends TEnum ? TStr | TStr<string, "*"> | TEnum | TAny :
  T extends { readonly t: "tuple" } ? TTuple | TAny :
  T extends TGeo<infer G> ? TGeo<G> | TAny :
  T | TAny;

/** What `lt`, `le`, `gt` and `ge` take beside `T`: its peers, less an Enum, which has no order to compare by (S2). */
type OrderPeer<T extends ValidType> = T extends TStr<string, infer B> ? BrandPeer<B, never> : Peer<T>;

// ---- Type descriptors with a run-time form ----------------------------------

export declare const kindTag: unique symbol;
export declare const dtypeTag: unique symbol;
export declare const nullTag: unique symbol;

/** A server type as a value: its text for the wire, its static type for the checker. */
export interface TypeSpec<T extends ValidType = ValidType, N extends boolean = false> {
  readonly text: TypeText;
  /** Suggested values, from `t.Hint`. They become a declared list on the column (§4.2). */
  readonly suggested?: readonly string[];
  /** Nominal identifier scheme, from `t.Brand` (§8.1). */
  readonly brand?: string;
  /** Returns canonical ClickHouse type text (`this.text`, decision 0233). */
  toString(): string;
  /** Zero-dependency Standard Schema v1.1 validator and Standard JSON Schema v1 converter (L10, ADR 0243). */
  readonly "~standard": StandardSchemaV1Props<
    InlineInputOf<TypeSpec<T, N>>,
    JsOf<ColType<T, N>>
  >;
  readonly [dtypeTag]: T;
  readonly [nullTag]: N;
}

export interface TypeSpecs {
  readonly Bool: TypeSpec<TBool, false>;
  readonly Int8: TypeSpec<TInt<8, true>, false>;
  readonly Int16: TypeSpec<TInt<16, true>, false>;
  readonly Int32: TypeSpec<TInt<32, true>, false>;
  readonly Int64: TypeSpec<TInt<64, true>, false>;
  readonly Int128: TypeSpec<TInt<128, true>, false>;
  readonly Int256: TypeSpec<TInt<256, true>, false>;
  readonly UInt8: TypeSpec<TInt<8, false>, false>;
  readonly UInt16: TypeSpec<TInt<16, false>, false>;
  readonly UInt32: TypeSpec<TInt<32, false>, false>;
  readonly UInt64: TypeSpec<TInt<64, false>, false>;
  readonly UInt128: TypeSpec<TInt<128, false>, false>;
  readonly UInt256: TypeSpec<TInt<256, false>, false>;
  readonly Float32: TypeSpec<TFloat, false>;
  readonly Float64: TypeSpec<TFloat, false>;
  readonly String: TypeSpec<TStr, false>;
  readonly Date: TypeSpec<TDate, false>;
  readonly Date32: TypeSpec<TDate, false>;
  readonly UUID: TypeSpec<TUuid, false>;
  readonly IPv4: TypeSpec<TIp, false>;
  readonly IPv6: TypeSpec<TIp, false>;
  /** ClickHouse native `Point` (`Tuple(Float64, Float64)`, `(lon, lat)` order; decision 0258). */
  readonly Point: TypeSpec<TGeo<"Point">, false>;
  /** ClickHouse native `Ring` (`Array(Point)`; decision 0258). */
  readonly Ring: TypeSpec<TGeo<"Ring">, false>;
  /** ClickHouse native `LineString` (`Array(Point)`; decision 0258). */
  readonly LineString: TypeSpec<TGeo<"LineString">, false>;
  /** ClickHouse native `MultiPoint` (`Array(Point)`; decision 0258). */
  readonly MultiPoint: TypeSpec<TGeo<"MultiPoint">, false>;
  /** ClickHouse native `MultiLineString` (`Array(LineString)`; decision 0258). */
  readonly MultiLineString: TypeSpec<TGeo<"MultiLineString">, false>;
  /** ClickHouse native `Polygon` (`Array(Ring)`; decision 0258). */
  readonly Polygon: TypeSpec<TGeo<"Polygon">, false>;
  /** ClickHouse native `MultiPolygon` (`Array(Polygon)`; decision 0258). */
  readonly MultiPolygon: TypeSpec<TGeo<"MultiPolygon">, false>;
  /** ClickHouse native `Geometry` (`Variant(LineString, MultiLineString, MultiPolygon, Point, Polygon, Ring, MultiPoint)`; decision 0258). */
  readonly Geometry: TypeSpec<TGeo<"Geometry">, false>;
  /** Branded Uber H3 spatial index stored as ClickHouse `UInt64` with nominal `"h3"` scheme preventing accidental integer arithmetic/mixing (decision 0258). */
  readonly H3Index: TypeSpec<TH3Index, false>;
  Decimal(precision: number, scale: number): TypeSpec<TDecimal, false>;
  FixedString(length: number): TypeSpec<TStr, false>;
  DateTime(tz?: string): TypeSpec<TTime, false>;
  DateTime64(precision: DateTimePrecision, tz?: string): TypeSpec<TTime, false>;
  Enum<const L extends string>(...labels: readonly L[]): TypeSpec<TEnum<L>, false>;
  /** Enum with explicit numeric codes (canonicalized in ascending code order; chooses `Enum8` when all codes fit in `[-128, 127]`, else `Enum16`). */
  Enum<const M extends Readonly<Record<string, number>>>(members: M): TypeSpec<TEnum<Extract<keyof M, string>>, false>;
  /** 8-bit Enum (`[-128, 127]`) from sequential labels (`1..n`) or an explicit `{ [label]: code }` map (decision 0108). */
  Enum8<const L extends string>(...labels: readonly L[]): TypeSpec<TEnum<L>, false>;
  Enum8<const M extends Readonly<Record<string, number>>>(members: M): TypeSpec<TEnum<Extract<keyof M, string>>, false>;
  /** 16-bit Enum (`[-32768, 32767]`) from sequential labels (`1..n`) or an explicit `{ [label]: code }` map (decision 0108). */
  Enum16<const L extends string>(...labels: readonly L[]): TypeSpec<TEnum<L>, false>;
  Enum16<const M extends Readonly<Record<string, number>>>(members: M): TypeSpec<TEnum<Extract<keyof M, string>>, false>;
  /** A `String` with suggested values, for a hand-written schema. The server type is still `String`. */
  Hint<const H extends string>(...values: readonly H[]): TypeSpec<TStr<H>, false>;
  /** A `String` carrying a nominal identifier brand (`scheme`). The server type is still `String` (§8.1). */
  Brand<const B extends string>(scheme: B): TypeSpec<TStr<string, B>, false>;
  /** The server has no `Nullable(Nullable(T))` or `Nullable(Point..Geometry)`, so the inner type is non-nullable and non-geo. */
  Nullable<T extends Exclude<ValidType, TGeo>>(inner: TypeSpec<T, false>): TypeSpec<T, true>;
  LowCardinality<T extends ValidType, N extends boolean>(inner: TypeSpec<T, N>): TypeSpec<T, N>;
  Array<T extends ValidType, N extends boolean>(item: TypeSpec<T, N>): TypeSpec<TArray<T, N>, false>;
  Map<K extends ValidType, V extends ValidType, VN extends boolean>(key: TypeSpec<K, false>, value: TypeSpec<V, VN>): TypeSpec<TMap<K, V, VN>, false>;
  /** ClickHouse native `JSON` semi-structured object type (decision 0139). */
  readonly JSON: TypeSpec<TJson, false>;
  /** ClickHouse `Tuple(...)` composite type with typed positional or named elements (decisions 0139, 0179). */
  Tuple<const Items extends readonly [TypeSpec<ValidType, boolean>, ...TypeSpec<ValidType, boolean>[]]>(
    ...items: Items
  ): TypeSpec<TTuple<{ readonly [K in keyof Items]: Items[K] extends TypeSpec<infer U, infer UN> ? ColType<U, UN> : ColType<TAny, boolean> }>, false>;
  Tuple<const Fields extends Readonly<Record<string, TypeSpec<ValidType, boolean>>>>(
    fields: Fields,
  ): TypeSpec<
    TTuple<
      readonly ColType[],
      { readonly [K in keyof Fields]: Fields[K] extends TypeSpec<infer U, infer UN> ? ColType<U, UN> : ColType<TAny, boolean> }
    >,
    false
  >;
  /** Any other server type, by its text. */
  opaque(typeText: string): TypeSpec<TOpaque, false>;
}

export declare const t: TypeSpecs;

// ---- Schemas ----------------------------------------------------------------

export interface ColType<T extends ValidType = ValidType, N extends boolean = boolean> {
  readonly dtype: T;
  readonly nullable: N;
}

/**
 * The static schema of a frame. Use `type`, not `interface`, for generated
 * schemas, so they satisfy the index signature.
 */
export type Schema = { readonly [column: string]: ColType };

/**
 * The schema of a frame built without static types: every column is `TAny`.
 * Under `noUncheckedIndexedAccess`, reach columns with `frame.col(name)` or
 * assert with `!`; the same holds for `fn.<name>`.
 */
export type DynamicSchema = { readonly [column: string]: ColType<TAny, boolean> };

export type SchemaSpec = { readonly [column: string]: TypeSpec<ValidType, boolean> };

export type SchemaOfSpec<Spec extends SchemaSpec> = {
  readonly [K in keyof Spec]: Spec[K] extends TypeSpec<infer T, infer N> ? ColType<T, N> : never;
};

export type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Narrows a computed type to a schema, where the checker cannot see that it is one. */
export type AsSchema<T> = T extends Schema ? T : never;

// ============================================================================
// 6. Expressions and reductions
// ============================================================================

/** "row" is a per-row expression. "agg" is a reduction or a composite of reductions. "scalar" is an uncorrelated scalar subquery usable beside either (decision 0177). */
export type Kind = "row" | "agg" | "scalar";

declare const litTag: unique symbol;
/** Structural brand marking row-independent constant expressions (`LitExpr`) so aggregate operators accept them without widening `Kind` (decision 0203). */
interface ConstExpr {
  readonly [litTag]: true;
}

type PeerKindMap = {
  readonly row: "row" | "scalar";
  readonly agg: "agg" | "scalar";
  readonly scalar: Kind;
};
type PeerKind<K extends Kind> = "scalar" | PeerKindMap[K];
type CombineKindMap = {
  readonly row: { readonly row: "row"; readonly agg: "agg"; readonly scalar: "row" };
  readonly agg: { readonly row: "agg"; readonly agg: "agg"; readonly scalar: "agg" };
  readonly scalar: { readonly row: "row"; readonly agg: "agg"; readonly scalar: "scalar" };
};
type CombineKind<A extends Kind, B extends Kind> = CombineKindMap[A][B];

/**
 * The part of an expression that verbs look at. Parameters are typed with
 * this plain interface so inference works; results are typed with `Val`.
 */
export interface Typed<K extends Kind = Kind, T extends ValidType = ValidType, N extends boolean = boolean> {
  readonly [kindTag]: K;
  readonly [dtypeTag]: T;
  readonly [nullTag]: N;
}

/** Row-independent constant expression typed with `ConstExpr`, accepted beside both `"row"` and `"agg"` peers (decision 0203). */
type ConstTyped<T extends ValidType = ValidType, N extends boolean = boolean> = Typed<"row", T, N> & ConstExpr;

type PeerArgMap<K2 extends Kind, T extends ValidType, N extends boolean> = {
  readonly row: Typed<K2, T, N>;
  readonly agg: Typed<K2, T, N> | ConstTyped<T, N>;
  readonly scalar: Typed<K2, T, N>;
};
type PeerArg<K extends Kind, K2 extends Kind, T extends ValidType, N extends boolean> = PeerArgMap<K2, T, N>[K];

/** What a statically invalid operation returns. It is not `Typed`, so nothing accepts it. */
export interface InvalidVal<Message extends string = string> {
  readonly error: Message;
}

export type RowValue = Typed<"row" | "scalar", ValidType, boolean>;
export type AggValue = Typed<"agg" | "scalar", ValidType, boolean>;
export type BoolValue = Typed<"row" | "scalar", TBool | TAny, boolean>;
export type BoolAggValue = Typed<"agg" | "scalar", TBool | TAny, boolean>;

/** A column named by string, or any row expression. Names are checked at compile (`E-NAME`). */
export type ColumnRef = string | RowValue;

/** Options on a sort key (`asc`, `desc`, or `{ by, dir, nulls, collate }`). */
export interface SortKeyOptions {
  /** Last by default, in both directions (S2). */
  readonly nulls?: "first" | "last";
  readonly collate?: string;
}

/** One explicit sort key descriptor, accepted in `sortBy` and `orderBy` (§5.2). */
export interface SortKeySpec<By = ColumnRef> extends SortKeyOptions {
  readonly by: By;
  readonly dir?: "asc" | "desc";
}

export type OrderSpec =
  | ColumnRef
  | SortKeySpec<ColumnRef>
  | readonly (ColumnRef | SortKeySpec<ColumnRef>)[];

export interface PartitionOrder {
  readonly by?: ColumnRef | readonly ColumnRef[];
  /** Must be total within the partition, or `E-ORDER` (S1). Defaults to the event-time and tie-break roles. */
  readonly orderBy?: OrderSpec;
}

/** Non-negative fixed duration input (including `0` for zero-width preceding/following bounds in `roll()`, decision 0193). */
export type NonNegativeFixedDurationInput = FixedDurationInput | 0;

export type RollOptions = (
  | {
      /** Elapsed time. The window covers (t - window, t] and includes same-time peers (S17). */
      readonly window: FixedDurationInput;
      /** The single time column the window runs over. Defaults to the event-time role. */
      readonly on?: ColumnRef;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly preceding?: never;
      readonly following?: never;
    }
  | {
      /** Centered or forward-looking time window `(t - preceding, t + following]` (or `[t - preceding, t + following]` when `closed: "both"`; flagged as lookahead by `checkCausal` when `following > 0`, decision 0193). */
      readonly preceding: FixedDurationInput;
      readonly following?: NonNegativeFixedDurationInput;
      /** The single time column the window runs over. Defaults to the event-time role. */
      readonly on?: ColumnRef;
      readonly closed?: "right" | "both";
      readonly window?: never;
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      /** Forward-looking time window `[t, t + following]` or centered `(t - preceding, t + following]` (flagged as lookahead by `checkCausal` when `following > 0`, decision 0193). */
      readonly preceding?: NonNegativeFixedDurationInput;
      readonly following: FixedDurationInput;
      /** The single time column the window runs over. Defaults to the event-time role. */
      readonly on?: ColumnRef;
      readonly closed?: "right" | "both";
      readonly window?: never;
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      /** A row-exact trailing window. Needs a total order. */
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly preceding?: never;
      readonly following?: never;
    }
  | {
      /** Centered or forward-looking row window `ROWS BETWEEN preceding PRECEDING AND following FOLLOWING` (non-negative integers; flagged as lookahead by `checkCausal` when `following > 0`, decision 0193). */
      readonly preceding: number;
      readonly following?: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly rows?: never;
      readonly on?: never;
      readonly closed?: never;
    }
  | {
      /** Forward-looking row window `ROWS BETWEEN preceding PRECEDING AND following FOLLOWING` (non-negative integers; flagged as lookahead by `checkCausal` when `following > 0`, decision 0193). */
      readonly preceding?: number;
      readonly following: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly rows?: never;
      readonly on?: never;
      readonly closed?: never;
    }
) & {
  readonly by?: ColumnRef | readonly ColumnRef[];
  /** NULL below this many values. Counts the joint sample (S21). 0 when not given: a window is a set of rows, and S4 says the rest. */
  readonly minPeriods?: number;
  readonly support?: Support;
};

export interface CumOptions extends PartitionOrder {
  readonly support?: Support;
}

export interface OverOptions {
  readonly by?: ColumnRef | readonly ColumnRef[];
  readonly support?: Support;
}

export declare const windowSpecTag: unique symbol;

/** Whether a reusable `WindowSpec` defines a partition/order window or a sliding rolling frame (decision 0189). */
export type WindowKind = "partition" | "roll";

/** Partition/order options for `window(...)` without a sliding frame (decision 0189). */
export interface WindowPartitionOptions {
  readonly by?: ColumnRef | readonly ColumnRef[];
  readonly orderBy?: OrderSpec;
  readonly support?: Support;
  readonly rows?: never;
  readonly window?: never;
  readonly preceding?: never;
  readonly following?: never;
  readonly on?: never;
  readonly closed?: never;
  readonly minPeriods?: never;
}

/**
 * Frozen reusable window specification built by `window(...)` (decisions 0189, 0219, 0224).
 * Pass directly to `.over(w)`, `.cum(w)`, `.roll(w)`, `.shift(n, w, { default })`, `.lag(n, w, { default })`,
 * `.lead(n, w, { default })`, `.diff(n, w)`, `.pctChange(n, w)`, wrap as `{ window: w }` / `{ window: w, default }`,
 * or call bound ranking helpers directly on `w`.
 */
export interface WindowSpec<K extends WindowKind = WindowKind> {
  readonly [windowSpecTag]: K;
  readonly then?: never;
  readonly by?: ColumnRef | readonly ColumnRef[];
  readonly orderBy?: OrderSpec;
  readonly rows?: number;
  readonly window?: FixedDurationInput;
  readonly preceding?: number | FixedDurationInput;
  readonly following?: number | FixedDurationInput;
  readonly on?: ColumnRef;
  readonly closed?: "right" | "both";
  readonly minPeriods?: number;
  readonly support?: Support;
  /** 1-based row number within this window's partition and order (`rowNumber().over(this)`). */
  rowNumber(): Expr<TInt<64, false>, false>;
  /** Competition rank (1, 1, 3) within this window's partition and order (`rank().over(this)`). */
  rank(): Expr<TInt<64, false>, false>;
  /** Dense rank (1, 1, 2) within this window's partition and order (`denseRank().over(this)`). */
  denseRank(): Expr<TInt<64, false>, false>;
  /** Assigns ordered partition rows into `n` roughly equal 1-based buckets (`ntile(n).over(this)`). */
  ntile(n: number): Expr<TInt<64, false>, false>;
  /** Relative rank `(rank - 1) / (partitionRows - 1)` in `[0, 1]` as `Float64` (`percentRank().over(this)`). */
  percentRank(): Expr<TFloat, false>;
  /** Cumulative distribution `peersOrBefore / partitionRows` in `(0, 1]` as `Float64` (`cumeDist().over(this)`). */
  cumeDist(): Expr<TFloat, false>;
  /** Value of `expr` at the 1-based `n`-th row of this window's partition (`nthValue(expr, n).over(this)`). */
  nthValue<T extends ValidType>(expr: Typed<"row", T, boolean>, n: number): Expr<T, true>;
}

/** Out-of-bounds fallback value accepted by `shift` / `lag` / `lead` `{ default }` (decisions 0189, 0219). */
export type ShiftDefault<T extends ValidType, N2 extends boolean = boolean> =
  | Lit<T>
  | Typed<"row" | "scalar", FillNullPeer<T>, N2>
  | RequiredPlaceholder
  | null;

/** Result dtype for `shift` / `lag` / `lead`, applying lossless numeric widening when `{ default }` is a wider numeric expression (decision 0219). */
export type ShiftDType<T extends ValidType, D> =
  [D] extends [Typed<"row" | "scalar", infer T2, boolean>]
    ? FillNullDType<T, T2>
    : T;

/** Result nullability for `shift` / `lag` / `lead`: narrows to receiver/default nullability when a non-null `default` fills partition edges (decision 0189). */
export type ShiftNull<N extends boolean, D> =
  [D] extends [undefined] ? true :
  [D] extends [null] ? true :
  [D] extends [Typed<"row" | "scalar", ValidType, infer N2>] ? Or<N, N2> :
  null extends D ? true :
  undefined extends D ? true :
  N;

/** Options for `shift`, `lag`, and `lead`, including out-of-bounds `default` fill (decisions 0189, 0219). */
export interface ShiftOptions<T extends ValidType = ValidType, D = ShiftDefault<T> | undefined> extends PartitionOrder {
  /** Fallback value used only when the shifted position falls past the partition edge (preserves actual in-partition NULLs). */
  readonly default?: D;
}

/** Options passing a reusable partition `WindowSpec` without combining with `by`/`orderBy` (decision 0224). */
export interface PartitionWindowOptions {
  /** Reusable partition/order `WindowSpec` created by `window({ by?, orderBy? })`. Cannot be combined with `by`/`orderBy`. */
  readonly window: WindowSpec<"partition">;
  readonly by?: never;
  readonly orderBy?: never;
}

/** Options combining a reusable partition `WindowSpec` with an optional out-of-bounds `default` (decision 0219). */
export interface ShiftWindowOptions<T extends ValidType = ValidType, D = ShiftDefault<T> | undefined> extends PartitionWindowOptions {
  /** Fallback value used only when the shifted position falls past the partition edge (preserves actual in-partition NULLs). */
  readonly default?: D;
}

export declare const placeholderTag: unique symbol;
export declare const requiredTag: unique symbol;

/**
 * A parameter written without a type: `param("side")` or `param.optional("side")`.
 * It takes the type and the domain of the column it is compared with, with
 * `Nullable` and `LowCardinality` removed, so a query never repeats what the
 * schema says (S25, S26). Accepted where a comparison or range takes a
 * literal; arithmetic needs `param(name, type)`.
 */
export interface Placeholder<Name extends string = string, Required extends boolean = boolean> {
  readonly [placeholderTag]: Name;
  readonly [requiredTag]: Required;
}

/** A required untyped placeholder (`param("name")`), rejecting `param.optional("name")` in non-predicate contexts (S26, decision 0222). */
export type RequiredPlaceholder<Name extends string = string> = Placeholder<Name, true>;

export type OptionalPlaceholder<Name extends string = string> = Placeholder<Name, false>;

/** True if any element in a rest argument list is a nullable expression. */
type AnyPartNull<P extends readonly unknown[]> = P extends readonly [infer H, ...infer T]
  ? Or<H extends Typed<Kind, ValidType, infer HN> ? HN : false, AnyPartNull<T>>
  : false;

/** Combines receiver kind with every `Typed` operand in a rest argument list (short-circuiting when receiver is already `"row"` or `"agg"`). */
type CombinePartsKind<K extends Kind, P extends readonly unknown[]> =
  K extends "scalar"
    ? P extends readonly [infer H, ...infer T]
      ? CombinePartsKind<H extends Typed<infer HK, ValidType, boolean> ? CombineKind<K, HK> : K, T>
      : K
    : K;

/** Boolean conjunction preserving covariance over `boolean` unions. */
type AndBool<A extends boolean, B extends boolean> = A extends false ? false : B extends false ? false : B;

/** True iff every operand in a rest argument list is `null` or a nullable expression. */
type AllNull<P extends readonly unknown[]> =
  P extends readonly [infer H, ...infer T]
    ? [H] extends [null]
      ? AllNull<T>
      : H extends Typed<Kind, ValidType, infer HN>
        ? AndBool<HN, AllNull<T>>
        : false
    : true;

type MapValScalar = string | boolean | bigint | number | Date | DateValue | InstantValue | DecimalValue;
type MapValType<V> =
  [V] extends [Typed<Kind, infer U, boolean>] ? U :
  [V] extends [string] ? TStr :
  [V] extends [boolean] ? TBool :
  [V] extends [bigint] ? TInt<64, true> :
  [V] extends [number] ? TFloat :
  [V] extends [Date | InstantValue] ? TTime :
  [V] extends [DateValue] ? TDate :
  [V] extends [DecimalValue] ? TDecimal :
  TAny;
type MapValNull<V> =
  [V] extends [Typed<Kind, ValidType, infer VN>] ? VN : false;

type MapValuesRecord<T extends ValidType, V> =
  T extends TEnum<infer L> ? Readonly<Partial<Record<L, V>>> :
  T extends ScalarCastType ? Readonly<Record<string, V>> :
  never;

/** Scalar target types accepted by `tryCast()`, `lit(null, type)`, `nullIf()`, and `mapValues()` (S8: ClickHouse `Nullable(...)` wraps scalar types only). */
export type ScalarCastType =
  | TBool
  | TInt
  | TFloat
  | TDecimal
  | TStr<string, string>
  | TEnum
  | TDate
  | TTime
  | TUuid
  | TIp
  | TH3Index
  | TAny;

type NullIfSentinel<T extends ValidType> =
  T extends ScalarCastType ? Lit<T> | RequiredPlaceholder : never;

type NullIfPeer<K extends Kind, K2 extends PeerKind<K>, T extends ValidType> =
  T extends ScalarCastType ? PeerArg<K, K2, Peer<T>, boolean> : never;

type FillNullNumPeer<T extends NumT> =
  T extends TInt<8 | 16 | 32, boolean> ? NumLike :
  T extends TInt ? TInt | TDecimal | TAny :
  T extends TFloat ? TFloat | TInt<8 | 16 | 32, boolean> | TAny :
  TDecimal | TInt | TAny;

type FillNullPeer<T extends ValidType> =
  T extends NumT ? FillNullNumPeer<T> :
  [T] extends [TAny] ? ValidType :
  T | TAny;

type FillNullNumDType<A extends NumT, B extends ValidType> =
  A extends TInt ? (B extends TInt ? FullInt<A, B> : B extends TFloat ? TFloat : B extends TDecimal ? TDecimal : A) :
  A extends TFloat ? (B extends TInt ? TFloat : A) :
  A extends TDecimal ? (B extends TInt ? TDecimal : A) :
  A;

type FillNullDType<A extends ValidType, B extends ValidType> =
  A extends NumT ? ([B] extends [TAny] ? A : FillNullNumDType<A, B>) :
  [A] extends [TAny] ? B :
  A;

type TypedPartDType<U> = U extends Typed<Kind, infer HT, boolean> ? HT : never;

type MaxBitsOf<W extends IntWidth> =
  256 extends W ? 256 :
  128 extends W ? 128 :
  64 extends W ? 64 :
  32 extends W ? 32 :
  16 extends W ? 16 :
  8;

type CommonIntUnion<All extends TInt> =
  [All extends TInt<infer SW, true> ? SW : never] extends [infer SB extends IntWidth]
    ? [All extends TInt<infer UW, false> ? UW : never] extends [infer UB extends IntWidth]
      ? [UB] extends [never]
        ? IntWidth extends SB ? TInt : TInt<MaxBitsOf<SB>, true>
        : [SB] extends [never]
          ? IntWidth extends UB ? TInt : TInt<MaxBitsOf<UB>, false>
          : IntWidth extends SB | UB ? TInt : TInt<MaxBitsOf<SB | NextSignedBits<UB>>, true>
      : TInt
    : TInt;

type CommonNumUnion<T extends NumT, Extra extends ValidType> =
  [Extra] extends [never] ? T :
  [Extract<T | Extra, TFloat>] extends [never]
    ? [Extract<T | Extra, TDecimal>] extends [never]
      ? CommonIntUnion<Extract<T | Extra, TInt>>
      : TDecimal
    : TFloat;

/** Lossless common dtype combining receiver `T` with peer dtype union `Extra` (`coalesce`/`greatest`/`least`, O(1), immediate identity for non-widening types, decision 0222). */
type CommonDType<T extends ValidType, Extra extends ValidType> =
  T extends TInt
    ? CommonNumUnion<T, Extra>
    : T extends TEnum
      ? [Extract<Extra, TStr<string, string>>] extends [never] ? T : TStr
      : T;

/** Lossless common dtype across receiver `T` and expression arguments `P` (O(1) non-recursive, decision 0222). */
type CommonPartsDType<T extends ValidType, P extends readonly unknown[]> =
  CommonDType<T, TypedPartDType<P[number]>>;

type CoalesceArg<K extends Kind, T extends ValidType, U extends ValidType = Peer<T>> =
  Lit<T> | RequiredPlaceholder | PeerArg<K, PeerKind<K>, U, boolean> | null;

type OrderArg<K extends Kind, T extends ValidType, U extends ValidType = OrderPeer<T>> =
  Lit<T> | RequiredPlaceholder | PeerArg<K, PeerKind<K>, U, boolean>;

export interface CoreOps<K extends Kind, T extends ValidType, N extends boolean> extends Typed<K, T, N> {
  /** Equality comparison (`=`); checks closed Enum domains at compile time. */
  eq(other: Lit<T> | Placeholder<string>): Val<K, TBool, N>;
  eq<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, Peer<T>, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Null-safe equality (`IS NOT DISTINCT FROM`): `NULL` equals `NULL`, `NULL` does not equal any non-NULL value; always non-nullable `Bool` (decision 0184). */
  eqNullSafe(other: Lit<T> | Placeholder<string> | null): Val<K, TBool, false>;
  eqNullSafe<K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, Peer<T>, boolean>): Val<CombineKind<K, K2>, TBool, false>;
  /** Inequality comparison (`!=`). */
  ne(other: Lit<T> | Placeholder<string>): Val<K, TBool, N>;
  ne<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, Peer<T>, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Membership test (`IN`). Accepts literal values, `lit(...)` expressions, a list `param()` placeholder, or a single-column frame semi-subquery (decisions 0177, 0224). */
  isIn(values: readonly (Lit<T> | ConstTyped<Peer<T>, false>)[] | Placeholder<string>): Val<K, TBool, N>;
  isIn<S extends Schema>(frame: SingleColFrame<S>): Val<K, TBool, N>;
  /** Negated membership test (`NOT IN`), matching `isIn(values).not()` under S27 3-valued logic (decisions 0184, 0224). */
  notIn(values: readonly (Lit<T> | ConstTyped<Peer<T>, false>)[] | Placeholder<string>): Val<K, TBool, N>;
  notIn<S extends Schema>(frame: SingleColFrame<S>): Val<K, TBool, N>;
  /** Tests NULL only. NaN is a value (S3). */
  isNull(): Val<K, TBool, false>;
  /** True when the value is not SQL NULL. */
  notNull(): Val<K, TBool, false>;
  /** Replaces SQL NULL with a fallback literal, untyped parameter, or compatible expression (allowing lossless numeric width widening; decision 0184). */
  fillNull(value: Lit<T> | RequiredPlaceholder): Val<K, T, false>;
  fillNull<T2 extends FillNullPeer<T>, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(
    value: PeerArg<K, K2, T2, N2>,
  ): Val<CombineKind<K, K2>, FillNullDType<T, T2>, N2>;
  /** First non-NULL value across this expression and fallbacks (`coalesce`), preserving lossless numeric widening (decision 0222). */
  coalesce<
    const First extends CoalesceArg<K, T>,
    const Rest extends readonly CoalesceArg<K, T>[] = readonly [],
    T1 extends Peer<T> = never,
    T2 extends Peer<T> = never,
  >(
    first: First & CoalesceArg<K, T, T1>,
    ...rest: Rest & readonly [CoalesceArg<K, T, T2>?, ...CoalesceArg<K, T>[]]
  ): Val<CombinePartsKind<K, readonly [First, ...Rest]>, T extends TInt ? CommonNumUnion<T, T1 | T2> : T, AndBool<N, AllNull<readonly [First, ...Rest]>>>;
  /** Returns NULL when equal to `sentinel`, otherwise this value (`nullIf`; safe division: `num.div(den.nullIf(0))`; scalar-only per S8, decision 0222). */
  nullIf(sentinel: NullIfSentinel<T>): Val<K, T, true>;
  nullIf<K2 extends PeerKind<K> = "scalar">(sentinel: NullIfPeer<K, K2, T>): Val<CombineKind<K, K2>, T, true>;
  /** Maps scalar values via a lookup record (`multiIf`), returning `fallback` (or NULL when omitted) for unmatched and NULL inputs. Keys are constrained to declared labels on closed `Enum` columns (scalar-only per S8, decisions 0184, 0222). */
  mapValues<V extends MapValScalar | Typed<PeerKind<K>, ValidType, boolean>>(
    record: MapValuesRecord<T, V>,
  ): Val<K, MapValType<V>, true>;
  mapValues<
    V extends MapValScalar | Typed<PeerKind<K>, ValidType, boolean>,
    F extends MapValScalar | Typed<PeerKind<K>, ValidType, boolean> | null,
  >(
    record: MapValuesRecord<T, V>,
    fallback: F,
  ): Val<K, MapValType<V>, [null] extends [F] ? true : Or<MapValNull<V>, MapValNull<F>>>;
  /** Converts on the server. */
  cast<U extends ValidType, UN extends boolean>(to: TypeSpec<U, UN>): Val<K, U, Or<N, UN>>;
  /** Safe conversion on the server returning `Nullable(U)` (`NULL` when input is `NULL`, malformed, or out of range; S8, decision 0184). */
  tryCast<U extends ScalarCastType>(type: TypeSpec<U, boolean>): Val<K, U, true>;
  /** Asserts a type without converting. Checked against the server's schema when one arrives (`schemaDrift`). */
  as<U extends ValidType, UN extends boolean>(type: TypeSpec<U, UN>): Val<K, U, UN>;
}

/** Endpoint inclusivity options for `between(low, high, options)`. */
export interface BetweenOptions {
  readonly minExclusive?: boolean;
  readonly maxExclusive?: boolean;
}

export interface OrderOps<K extends Kind, T extends ValidType, N extends boolean> {
  /** Strictly less than (`<`). */
  lt(other: Lit<T> | Placeholder<string>): Val<K, TBool, N>;
  lt<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, OrderPeer<T>, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Less than or equal (`<=`). */
  le(other: Lit<T> | Placeholder<string>): Val<K, TBool, N>;
  le<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, OrderPeer<T>, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Strictly greater than (`>`). */
  gt(other: Lit<T> | Placeholder<string>): Val<K, TBool, N>;
  gt<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, OrderPeer<T>, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Greater than or equal (`>=`). */
  ge(other: Lit<T> | Placeholder<string>): Val<K, TBool, N>;
  ge<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, OrderPeer<T>, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Range test (`low <= x <= high` by default; pass `{ minExclusive, maxExclusive }` for open/half-open bounds). Accepts literals, parameters, or ordered peer expressions. */
  between(low: Lit<T> | Placeholder<string>, high: Lit<T> | Placeholder<string>, options?: BetweenOptions): Val<K, TBool, N>;
  between<K1 extends PeerKind<K> = "scalar", N1 extends boolean = false, K2 extends PeerKind<K> = "scalar", N2 extends boolean = false>(
    low: Lit<T> | Placeholder<string> | PeerArg<K, K1, OrderPeer<T>, N1>,
    high: Lit<T> | Placeholder<string> | PeerArg<K, K2, OrderPeer<T>, N2>,
    options?: BetweenOptions,
  ): Val<CombineKind<CombineKind<K, K1>, K2>, TBool, Or<N, Or<N1, N2>>>;
  /** Clamps values into `[lo, hi]` (propagates NULL and float NaN; rejects inverted literal bounds; preserves lossless numeric widening). */
  clamp(lo: Lit<T> | RequiredPlaceholder, hi: Lit<T> | RequiredPlaceholder): Val<K, T, N>;
  clamp<
    K1 extends PeerKind<K> = "scalar",
    N1 extends boolean = false,
    K2 extends PeerKind<K> = "scalar",
    N2 extends boolean = false,
    T1 extends OrderPeer<T> = never,
    T2 extends OrderPeer<T> = never,
  >(
    lo: Lit<T> | RequiredPlaceholder | PeerArg<K, K1, T1, N1>,
    hi: Lit<T> | RequiredPlaceholder | PeerArg<K, K2, T2, N2>,
  ): Val<CombineKind<CombineKind<K, K1>, K2>, T extends TInt ? CommonNumUnion<T, T1 | T2> : T, Or<N, Or<N1, N2>>>;
  /** Maximum value across this expression and one or more peers (propagates NULL and float NaN; preserves lossless numeric widening). */
  greatest<
    const First extends OrderArg<K, T>,
    const Rest extends readonly OrderArg<K, T>[] = readonly [],
    T1 extends OrderPeer<T> = never,
    T2 extends OrderPeer<T> = never,
  >(
    first: First & OrderArg<K, T, T1>,
    ...rest: Rest & readonly [OrderArg<K, T, T2>?, ...OrderArg<K, T>[]]
  ): Val<CombinePartsKind<K, readonly [First, ...Rest]>, T extends TInt ? CommonNumUnion<T, T1 | T2> : T, Or<N, AnyPartNull<readonly [First, ...Rest]>>>;
  /** Minimum value across this expression and one or more peers (propagates NULL and float NaN; preserves lossless numeric widening). */
  least<
    const First extends OrderArg<K, T>,
    const Rest extends readonly OrderArg<K, T>[] = readonly [],
    T1 extends OrderPeer<T> = never,
    T2 extends OrderPeer<T> = never,
  >(
    first: First & OrderArg<K, T, T1>,
    ...rest: Rest & readonly [OrderArg<K, T, T2>?, ...OrderArg<K, T>[]]
  ): Val<CombinePartsKind<K, readonly [First, ...Rest]>, T extends TInt ? CommonNumUnion<T, T1 | T2> : T, Or<N, AnyPartNull<readonly [First, ...Rest]>>>;
}

export interface NumericOps<K extends Kind, T extends NumLike, N extends boolean> {
  /** Addition (`+`). */
  add(other: Lit<T>): Val<K, Arith<"add", T, T>, N>;
  add<T2 extends NumLike, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, T2, N2>): Val<CombineKind<K, K2>, Arith<"add", T, T2>, Or<N, N2>>;
  /** Subtraction (`-`). */
  sub(other: Lit<T>): Val<K, Arith<"sub", T, T>, N>;
  sub<T2 extends NumLike, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, T2, N2>): Val<CombineKind<K, K2>, Arith<"sub", T, T2>, Or<N, N2>>;
  /** Reversed subtraction (`lhs - x`; decision 0184). */
  rsub(lhs: Lit<T>): Val<K, Arith<"sub", T, T>, N>;
  rsub<T2 extends NumLike, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(lhs: PeerArg<K, K2, T2, N2>): Val<CombineKind<K, K2>, Arith<"sub", T2, T>, Or<N, N2>>;
  /** Multiplication (`*`). */
  mul(other: Lit<T>): Val<K, Arith<"mul", T, T>, N>;
  mul<T2 extends NumLike, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, T2, N2>): Val<CombineKind<K, K2>, Arith<"mul", T, T2>, Or<N, N2>>;
  /**
   * True division. `Float64` whatever `sql_compatible_division_for_integers` says (S14). With a decimal on either side and no
   * float it is a decimal, rounded half away from zero at the places of the dividend, or of the divisor where the dividend is
   * an integer, and NULL on a zero divisor (S13).
   */
  div(other: Lit<T>): Val<K, MeanOf<T>, QuotientNull<MeanOf<T>, N>>;
  div<T2 extends NumLike, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, T2, N2>): Val<CombineKind<K, K2>, Quotient<T, T2>, QuotientNull<Quotient<T, T2>, Or<N, N2>>>;
  /** Reversed true division (`lhs / x`; decision 0184). */
  rdiv(lhs: Lit<T>): Val<K, MeanOf<T>, QuotientNull<MeanOf<T>, N>>;
  rdiv<T2 extends NumLike, N2 extends boolean, K2 extends PeerKind<K> = "scalar">(lhs: PeerArg<K, K2, T2, N2>): Val<CombineKind<K, K2>, Quotient<T2, T>, QuotientNull<Quotient<T2, T>, Or<N, N2>>>;
  /** Safe division returning `NULL` whenever `den = 0`, either operand is `NULL`, or the float quotient is non-finite (`±Inf`/`NaN`; decision 0184). */
  divOrNull(den: Lit<T>): Val<K, MeanOf<T>, true>;
  divOrNull<T2 extends NumLike, K2 extends PeerKind<K> = "scalar">(den: PeerArg<K, K2, T2, boolean>): Val<CombineKind<K, K2>, Quotient<T, T2>, true>;
  /** Safe division returning `0` whenever `divOrNull(den)` would return `NULL` (zero divisor, `NULL` operand, or non-finite float quotient); always non-nullable (decision 0184). */
  divOrZero(den: Lit<T>): Val<K, MeanOf<T>, false>;
  divOrZero<T2 extends NumLike, K2 extends PeerKind<K> = "scalar">(den: PeerArg<K, K2, T2, boolean>): Val<CombineKind<K, K2>, Quotient<T, T2>, false>;
  /**
   * Rounds toward minus infinity. NULL on a zero divisor, never an exception,
   * and where the quotient leaves the type (S14). An integer takes a divisor
   * of its own type.
   */
  floordiv<K2 extends PeerKind<K> = "scalar">(other: Lit<T> | PeerArg<K, K2, Divisor<T>, boolean>): Val<CombineKind<K, K2>, FloorQuotient<T>, true>;
  /** What `floordiv` leaves, `a − b · floordiv(a, b)`: it has the sign of the divisor (S14). */
  mod<K2 extends PeerKind<K> = "scalar">(other: Lit<T> | PeerArg<K, K2, Divisor<T>, boolean>): Val<CombineKind<K, K2>, Remainder<T>, true>;
  /** Exponentiation (`x ^ exponent`). NULL when the base or the exponent is (decisions/0026). */
  pow(exponent: number): Val<K, FloatOf<T>, N>;
  pow<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(exponent: PeerArg<K, K2, NumLike, N2>): Val<CombineKind<K, K2>, FloatOf<T>, Or<N, N2>>;
  /** Arithmetic negation (`-x`). */
  neg(): Val<K, Negated<T>, N>;
  /** Absolute value (`|x|`). */
  abs(): Val<K, Absolute<T>, N>;
  /**
   * Promotes to the next wider type, for arithmetic that could wrap (`A-INT-WRAP`). A decimal becomes the next size at its
   * widest precision, 18, 38 or 76 digits, with the same places (S13).
   */
  widen(): Val<K, Widened<T>, N>;
  /**
   * Rounds to `decimals` decimal places (default `0`, integer in `[-30, 30]`; negative rounds left of the decimal point)
   * using half-to-even (banker's) tie breaking (decision 0107). Preserves numeric type and nullability.
   */
  round(decimals?: number): Val<K, T, N>;
  /** Largest integer <= x, preserving numeric type and nullability. */
  floor(): Val<K, T, N>;
  /** Smallest integer >= x, preserving numeric type and nullability. */
  ceil(): Val<K, T, N>;
  /** Sign of x (`-1`, `0`, or `1` as `Int8`; preserves nullability). */
  sign(): Val<K, TInt<8, true>, N>;
  /** Natural logarithm (`ln(x)`). IEEE 754 `Float64`: `ln(0) = -Infinity`, `ln(x < 0) = NaN`, `NULL` propagates (decision 0127). */
  ln(): Val<K, FloatOf<T>, N>;
  /** Base-2 logarithm (`log2(x)` -> `Float64`). */
  log2(): Val<K, FloatOf<T>, N>;
  /** Base-10 logarithm (`log10(x)` -> `Float64`). */
  log10(): Val<K, FloatOf<T>, N>;
  /** Natural exponential (`e^x`). IEEE 754 `Float64`; `NULL` propagates (decision 0127). */
  exp(): Val<K, FloatOf<T>, N>;
  /** Square root (`√x`). IEEE 754 `Float64`: `sqrt(x < 0) = NaN`, `NULL` propagates (decision 0127). */
  sqrt(): Val<K, FloatOf<T>, N>;
  /** Gauss error function (`erf(x)`). IEEE 754 `Float64`; `NULL` propagates (decision 0127). */
  erf(): Val<K, FloatOf<T>, N>;
  /** Complementary error function (`1 - erf(x)`). IEEE 754 `Float64`; `NULL` propagates (decision 0127). */
  erfc(): Val<K, FloatOf<T>, N>;
}

export interface FloatOps<K extends Kind, N extends boolean> {
  /** True when the float value is IEEE `NaN`; preserves `NULL`. */
  isNaN(): Val<K, TBool, N>;
  /** Converts NaN to NULL, for pandas-style handling at the boundary (S3). */
  nanToNull(): Val<K, TFloat, true>;
  /** True when the float value is finite (neither `NaN` nor `±Inf`); preserves `NULL` (decision 0184). */
  isFinite(): Val<K, TBool, N>;
  /** True when the float value is `+Inf` or `-Inf` (false for finite values and `NaN`); preserves `NULL` (decision 0184). */
  isInfinite(): Val<K, TBool, N>;
  /** Keeps finite float values and converts `NaN` and `±Inf` to `NULL` (S3, decision 0184). */
  finiteOrNull(): Val<K, TFloat, true>;
}

export interface BoolOps<K extends Kind, N extends boolean> {
  /** Logical conjunction (`AND`). */
  and(other: boolean): Val<K, TBool, N>;
  and<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, TBool | TAny, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Logical disjunction (`OR`). */
  or(other: boolean): Val<K, TBool, N>;
  or<N2 extends boolean, K2 extends PeerKind<K> = "scalar">(other: PeerArg<K, K2, TBool | TAny, N2>): Val<CombineKind<K, K2>, TBool, Or<N, N2>>;
  /** Logical negation (`NOT`). */
  not(): Val<K, TBool, N>;
}

// ---- Reductions: kernels are offered on row expressions ---------------------

/** Comparable scalar types accepted as keys in `argMax`/`argMin` (single expression, priority tuple, or sort-key specs). */
export type ArgByType = TBool | TInt | TFloat | TDecimal | TStr | TEnum | TDate | TTime | TUuid | TIp | TAny;
/** One key expression or explicit sort-key spec (`r.priority.asc()`, `r.ts.desc()`) accepted by `argMax`/`argMin`. */
export type ArgByItem =
  | Typed<"row", ArgByType, boolean>
  | SortKeySpec<Typed<"row", ArgByType, boolean> | RowValue>;
/** Single comparable key expression/sort-key spec or non-empty priority tuple of keys. */
export type ArgByExpr =
  | ArgByItem
  | readonly [ArgByItem, ...ArgByItem[]];

/** ClickHouse anyOrNull/argMaxOrNull/argMinOrNull keep Array and Map non-nullable (empty []/{}), while Tuple, JSON, and scalars become Nullable. */
export type AggNull<T extends ValidType> = [T] extends [TArray | AnyMap] ? false : true;

export interface CommonKernels<T extends ValidType, N extends boolean> {
  /** Counts non-NULL values. The free function `count()` counts rows (S3). */
  count(): Agg<TInt<64, false>, false>;
  /** Counts distinct non-NULL values; exact unless `approx` (S11). */
  nunique(options?: { readonly approx?: boolean }): Agg<TInt<64, false>, false>;
  /** First non-NULL value in the group or window by an explicit total `orderBy` (S1). */
  first(options?: { readonly orderBy?: OrderSpec }): Agg<T, AggNull<T>>;
  /** Last non-NULL value in the group or window by an explicit total `orderBy` (S1). */
  last(options?: { readonly orderBy?: OrderSpec }): Agg<T, AggNull<T>>;
  /** Value of this expression at the row maximizing `by` (single expression, priority tuple, or sort-key specs like `r.priority.asc(), r.ts.desc()`). */
  argMax(by: ArgByExpr): Agg<T, AggNull<T>>;
  argMax(first: SortKeySpec<Typed<"row", ArgByType, boolean> | RowValue>, ...tieBreaks: readonly ArgByItem[]): Agg<T, AggNull<T>>;
  /** Value of this expression at the row minimizing `by` (single expression, priority tuple, or sort-key specs like `r.priority.asc(), r.ts.desc()`). */
  argMin(by: ArgByExpr): Agg<T, AggNull<T>>;
  argMin(first: SortKeySpec<Typed<"row", ArgByType, boolean> | RowValue>, ...tieBreaks: readonly ArgByItem[]): Agg<T, AggNull<T>>;
  /** Collects non-NULL values into a non-nullable `Array(T)` (`[]` on empty/all-NULL; decision 0177). */
  groupArray(): Agg<TArray<T, false>, false>;
  /** Collects distinct non-NULL values into a non-nullable `Array(T)` under S5 equality (decision 0177). */
  groupUniqArray(): Agg<TArray<T, false>, false>;
  /** Top `k` most frequent non-NULL values as `Array(T)` (ClickHouse `topK(k[, loadFactor])`; `[]` on empty/all-NULL groups, decision 0193). */
  topK(k: number, options?: { readonly loadFactor?: number }): Agg<TArray<T, false>, false>;
  /** Arbitrary non-NULL value from the group or window (ClickHouse `anyOrNull`; decision 0177). */
  any(): Agg<T, AggNull<T>>;
  /** Arbitrary last non-NULL value from the group or window (ClickHouse `anyLastOrNull`; decision 0177). */
  anyLast(): Agg<T, AggNull<T>>;
  /** The value `n` rows earlier in the partition's order. A negative `n` looks ahead. Optional `default` fills only out-of-bounds edges and supports untyped `param()` and lossless numeric widening (decisions 0189, 0219). */
  shift<D extends ShiftDefault<T> | undefined = undefined>(
    n?: number,
    options?: ShiftOptions<T, D> | ShiftWindowOptions<T, D>,
  ): Expr<ShiftDType<T, D>, ShiftNull<N, D>>;
  shift<D extends ShiftDefault<T> | undefined = undefined>(
    n: number,
    spec: WindowSpec<"partition">,
    options?: { readonly default?: D },
  ): Expr<ShiftDType<T, D>, ShiftNull<N, D>>;
  /** Causal backward alias for `shift(n, options)` (`n >= 0`, default `1`, decisions 0189, 0219). */
  lag<D extends ShiftDefault<T> | undefined = undefined>(
    n?: number,
    options?: ShiftOptions<T, D> | ShiftWindowOptions<T, D>,
  ): Expr<ShiftDType<T, D>, ShiftNull<N, D>>;
  lag<D extends ShiftDefault<T> | undefined = undefined>(
    n: number,
    spec: WindowSpec<"partition">,
    options?: { readonly default?: D },
  ): Expr<ShiftDType<T, D>, ShiftNull<N, D>>;
  /** Forward look-ahead alias for `shift(-n, options)` (`n >= 0`, default `1`; flagged by `checkCausal`, decisions 0189, 0219). */
  lead<D extends ShiftDefault<T> | undefined = undefined>(
    n?: number,
    options?: ShiftOptions<T, D> | ShiftWindowOptions<T, D>,
  ): Expr<ShiftDType<T, D>, ShiftNull<N, D>>;
  lead<D extends ShiftDefault<T> | undefined = undefined>(
    n: number,
    spec: WindowSpec<"partition">,
    options?: { readonly default?: D },
  ): Expr<ShiftDType<T, D>, ShiftNull<N, D>>;
}

export interface StringKernels {
  /** Concatenates non-NULL string or Enum values with `sep`; NULL on empty or all-NULL groups (S3, S4, decision 0177). */
  stringAgg(sep: string): Agg<TStr, true>;
}

export interface OrderKernels<T extends ValidType> {
  /** Minimum non-NULL, non-NaN value (S3). */
  min(): Agg<T, true>;
  /** Maximum non-NULL, non-NaN value (S3). */
  max(): Agg<T, true>;
}

export interface NumericKernels<T extends NumLike> {
  /** Sum of non-NULL values; 0 for no rows, as in pandas and ClickHouse (S4). */
  sum(): Agg<SumOf<T>, false>;
  /** Sum of non-NULL values; NULL below `minCount` values. */
  sum(options: { readonly minCount: number }): Agg<SumOf<T>, true>;
  /** NULL for no values: shorthand for `sum({ minCount: 1 })`. NULL, not NaN, since integer and decimal sums cannot hold NaN. */
  sumOrNull(): Agg<SumOf<T>, true>;
  /** Arithmetic mean of non-NULL values (NULL on empty input). */
  mean(): Agg<MeanOf<T>, true>;
  /** 50th percentile; exact unless `approx` (S11). */
  median(options?: { readonly approx?: boolean }): Agg<FloatOf<T>, true>;
  /** R-7 interpolation, exact unless `approx` (S11). */
  quantile(p: number, options?: { readonly approx?: boolean }): Agg<FloatOf<T>, true>;
  /** Multiple quantiles in one pass (R-7 interpolation, exact unless `approx`; returns `[]` on empty/all-NULL groups, S11, decision 0193). */
  quantiles(levels: readonly [number, ...number[]] | readonly number[], options?: { readonly approx?: boolean }): Agg<TArray<FloatOf<T>, false>, false>;
  /** Standard deviation; sample by default, NULL for fewer than ddof + 1 values (S12). */
  std(options?: { readonly ddof?: 0 | 1 }): Agg<FloatOf<T>, true>;
  /** Variance; sample by default, NULL for fewer than ddof + 1 values (S12). */
  var(options?: { readonly ddof?: 0 | 1 }): Agg<FloatOf<T>, true>;
  /** Covariance with `other`; sample by default (S12). */
  cov(other: Typed<"row", NumLike, boolean>, options?: { readonly ddof?: 0 | 1 }): Agg<FloatOf<T>, true>;
  /** Pearson correlation coefficient with `other`. */
  corr(other: Typed<"row", NumLike, boolean>): Agg<FloatOf<T>, true>;
  /**
   * Σ(x·w) / Σw over the rows where both are present, computed in `Float64` from the values as `Float64` (S11, §17). For two
   * integer columns the quotient of the exact sums is written out, `x.widen().mul(w.widen()).sum().div(w.widen().sum())`, at
   * about twice the time. Of a decimal by a decimal or an integer it stays a decimal: the exact sum of the exact products
   * over the exact sum of the weights, with the value's places, NULL where the weights sum to zero; a float weight beside a
   * decimal value is `E-TYPE` at plan compile (S13).
   */
  wavg(weight: Typed<"row", NumLike, boolean>): Agg<MeanOf<T>, true>;
  /** Exponentially weighted moving average parameterized by time or row `halflife`. */
  ewm(options: { readonly halflife: FixedDurationInput | { readonly rows: number }; readonly orderBy?: OrderSpec }): Agg<FloatOf<T>, true>;
  /** Difference from the value `n` rows earlier (`x - x.shift(n)`). */
  diff(n?: number, options?: PartitionOrder | PartitionWindowOptions): Expr<Arith<"sub", T, T> extends ValidType ? Arith<"sub", T, T> : TAny, true>;
  diff(n: number, spec: WindowSpec<"partition">): Expr<Arith<"sub", T, T> extends ValidType ? Arith<"sub", T, T> : TAny, true>;
  /** `(x − prev) / prev`, where `prev` is `shift(n)`, as a `Float64`. */
  pctChange(n?: number, options?: PartitionOrder | PartitionWindowOptions): Expr<FloatOf<T>, true>;
  pctChange(n: number, spec: WindowSpec<"partition">): Expr<FloatOf<T>, true>;
}

export interface BoolKernels {
  /** Counts true values. */
  sum(): Agg<TInt<64, false>, false>;
  /** Share of true values among non-NULL ones. */
  mean(): Agg<TFloat, true>;
}

// ---- Combinators and scopes: offered on reductions --------------------------

export interface AggOps<T extends ValidType, N extends boolean> {
  /** Restricts the reduction to matching rows. */
  where(predicate: BoolValue): Agg<T, N>;
  /** Reduces over distinct non-NULL values only. */
  distinct(): Agg<T, N>;
  /**
   * A sliding window. Applied to a composite, it distributes to every leaf on
   * one shared window and defines one sample (S21).
   */
  roll(options: RollOptions): Expr<T, true>;
  roll(spec: WindowSpec<"roll">): Expr<T, true>;
  /** Running cumulative reduction from partition start through the current row. */
  cum(options?: CumOptions): Expr<T, N>;
  cum(spec: WindowSpec<"partition">): Expr<T, N>;
  /** Partition-wide window broadcast without collapsing rows (or rolling window when passed a rolling `WindowSpec`, decision 0189). */
  over(options?: OverOptions): Expr<T, N>;
  over(spec: WindowSpec<"partition">): Expr<T, N>;
  over(spec: WindowSpec<"roll">): Expr<T, true>;
  over(spec: WindowSpec): Expr<T, boolean>;
}

// ---- Accessors: hang off expressions, never off column namespaces (L2) ------

type StrOperand = string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, boolean>;

export interface StringAccessors<N extends boolean> {
  /** Explicitly erase any declared identifier scheme brand for intentional unbranded comparisons/unions (§8.1). */
  unbrand(): Expr<TStr, N>;
  /** True when string matches RE2 regex `pattern` (`match`, alias of `str.match`). */
  matches(pattern: string | Placeholder<string>): Expr<TBool, N>;
  matches<N2 extends boolean>(pattern: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
  /** UTF-8 aware (S19). */
  readonly str: {
    /** UTF-8 character count. */
    len(): Expr<TInt<64, false>, N>;
    /** Lowercase UTF-8 string. */
    lower(): Expr<TStr, N>;
    /** Uppercase UTF-8 string. */
    upper(): Expr<TStr, N>;
    /** By character. `start` counts from 1, as `arr.at` does, and is 1 or more; `length` is 0 or more. */
    slice(start: number, length?: number): Expr<TStr, N>;
    /** True when the string contains `needle` (string literal, `String` parameter, or string expression; decisions 0110, 0184). */
    contains(needle: string | Placeholder<string>): Expr<TBool, N>;
    contains<N2 extends boolean>(needle: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** Case-insensitive UTF-8 substring test (`positionCaseInsensitiveUTF8(s, needle) > 0`; decision 0184). */
    icontains(needle: string | Placeholder<string>): Expr<TBool, N>;
    icontains<N2 extends boolean>(needle: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** True when the string starts with `prefix` (string literal, `String` parameter, or string expression; decisions 0110, 0184). */
    startsWith(prefix: string | Placeholder<string>): Expr<TBool, N>;
    startsWith<N2 extends boolean>(prefix: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** True when the string ends with `suffix` (string literal, `String` parameter, or string expression; decisions 0110, 0184). */
    endsWith(suffix: string | Placeholder<string>): Expr<TBool, N>;
    endsWith<N2 extends boolean>(suffix: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** SQL `LIKE` pattern match (`%` and `_` wildcards; string literal, `String` parameter, or string expression; decisions 0110, 0184). */
    like(pattern: string | Placeholder<string>): Expr<TBool, N>;
    like<N2 extends boolean>(pattern: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** Case-insensitive Unicode SQL `ILIKE` pattern match (`%` and `_` wildcards; string literal, `String` parameter, or string expression; decision 0184). */
    ilike(pattern: string | Placeholder<string>): Expr<TBool, N>;
    ilike<N2 extends boolean>(pattern: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** Concatenates this string with one or more string literals, `String` parameters, or string expressions. NULL if any operand is NULL (decisions 0107, 0179). */
    concat<
      const First extends StrOperand,
      const Rest extends readonly StrOperand[],
    >(first: First, ...rest: Rest): Expr<TStr, Or<N, AnyPartNull<readonly [First, ...Rest]>>>;
    /** Replaces every occurrence of `find` with `replacement` (`replaceAll`). */
    replace(find: string | RequiredPlaceholder, replacement: string | RequiredPlaceholder): Expr<TStr, N>;
    replace<N1 extends boolean = false, N2 extends boolean = false>(
      find: string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, N1>,
      replacement: string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, N2>,
    ): Expr<TStr, Or<N, Or<N1, N2>>>;
    /** Replaces only the first occurrence of `find` with `replacement` (`replaceOne`). */
    replaceOne(find: string | RequiredPlaceholder, replacement: string | RequiredPlaceholder): Expr<TStr, N>;
    replaceOne<N1 extends boolean = false, N2 extends boolean = false>(
      find: string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, N1>,
      replacement: string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, N2>,
    ): Expr<TStr, Or<N, Or<N1, N2>>>;
    /** Strips leading and trailing ASCII space (`trimBoth`). */
    trim(): Expr<TStr, N>;
    /** Strips leading ASCII space (`trimLeft`). */
    trimLeft(): Expr<TStr, N>;
    /** Strips trailing ASCII space (`trimRight`). */
    trimRight(): Expr<TStr, N>;
    /** Splits string by constant separator (`splitByString` requires const `String` in ClickHouse); `NULL` input yields `[]`. */
    split(separator: string | RequiredPlaceholder): Expr<TArray<TStr, false>, false>;
    /** True when string matches RE2 regex `pattern` (`match`; accepts string literal, `String` parameter, or string expression; decision 0184). */
    match(pattern: string | Placeholder<string>): Expr<TBool, N>;
    match<N2 extends boolean>(pattern: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TBool, Or<N, N2>>;
    /** Extracts first RE2 regex match or capture group `pattern` (`extract` requires const `String` in ClickHouse; `""` when unmatched). */
    extract(pattern: string | RequiredPlaceholder): Expr<TStr, N>;
    /** Extracts all non-overlapping RE2 regex matches (or first capture group) as `Array(String)` (`extractAll` requires const `String` in ClickHouse; `[]` on `NULL`). */
    extractAll(pattern: string | RequiredPlaceholder): Expr<TArray<TStr, false>, false>;
    /** Replaces every RE2 regex match of `pattern` with `replacement` (`replaceRegexpAll`; accepts string literals, parameters, or expressions; decision 0184). */
    replaceRegex(pattern: string | RequiredPlaceholder, replacement: string | RequiredPlaceholder): Expr<TStr, N>;
    replaceRegex<N1 extends boolean = false, N2 extends boolean = false>(
      pattern: string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, N1>,
      replacement: string | RequiredPlaceholder | Typed<"row", TStr<string, string> | TAny, N2>,
    ): Expr<TStr, Or<N, Or<N1, N2>>>;
    /** Pads left with `pad` (default `" "`) to UTF-8 length `length`, truncating if longer (`leftPadUTF8`). */
    padLeft(length: number, pad?: string): Expr<TStr, N>;
    /** Pads right with `pad` (default `" "`) to UTF-8 length `length`, truncating if longer (`rightPadUTF8`). */
    padRight(length: number, pad?: string): Expr<TStr, N>;
    /** 1-based UTF-8 character index of `needle`, or `0` when absent (`positionUTF8`). */
    position(needle: string | RequiredPlaceholder): Expr<TInt<64, false>, N>;
    position<N2 extends boolean>(needle: Typed<"row", TStr<string, string> | TAny, N2>): Expr<TInt<64, false>, Or<N, N2>>;
  };
  /** Byte-wise. */
  readonly bytes: {
    /** Raw byte length. */
    len(): Expr<TInt<64, false>, N>;
    /** 1-based raw byte slice. */
    slice(start: number, length?: number): Expr<TStr, N>;
  };
  /** String-to-date/timestamp parsing. */
  readonly dt: {
    /** Parses text into `Nullable(U)` using explicit target `type` (`parseDateTime64BestEffortOrNull` / `parseDateTime64OrNull`). */
    parse<U extends TDate | TTime = TTime>(options: {
      readonly tz?: string;
      readonly format?: string;
      readonly type: TypeSpec<U, boolean>;
    }): Expr<U, true>;
    /** Parses text into `Nullable(DateTime64(3, 'UTC'))` by default (`parseDateTime64BestEffortOrNull`). */
    parse(options?: {
      readonly tz?: string;
      readonly format?: string;
    }): Expr<TTime, true>;
  };
}

/** Offered on an Enum column, and on a string column with suggestions. */
export interface EnumAccessors<L extends string, N extends boolean> {
  /** One predicate per known label: `r.side.is.BUY`. These complete in a console with no types (§4.4). */
  readonly is: { readonly [Label in L]: Expr<TBool, N> };
  /** The known labels as values. */
  readonly values: { readonly [Label in L]: Label };
}

/**
 * A temporal expression accepted as an `inRange` endpoint or `dt.diff` operand, such as `ago("1h")`, `now()`, or
 * another temporal column. It has the kind of its receiver: a date beside a `Date`, an instant beside a `DateTime`.
 * `ago()` and `now()` are instants, so neither is an endpoint beside a `Date` (S27).
 */
export type TimeBoundExpr<NBound extends boolean = boolean, T extends TDate | TTime = TDate | TTime> = Typed<"row", T | TAny, NBound>;

/** Integer offset accepted by `addMonths` and `addDays` (literal, parameter, or integer row expression). */
export type IntOffset<N extends boolean = false> =
  | number
  | bigint
  | Placeholder<string>
  | Typed<"row", TInt | TAny, N>;

export interface TimeAccessors<T extends TDate | TTime, N extends boolean> {
  /**
   * Half-open: from ≤ t < to. Accepts UTC strings, Dates, untyped parameters
   * (`param("from")`, `param.optional("from")`) and temporal expressions such
   * as `ago("1h")` and `now()` (S15, S25, S26).
   */
  inRange(from: Lit<T> | Placeholder<string>, to: Lit<T> | Placeholder<string>): Expr<TBool, N>;
  inRange<N1 extends boolean = false, N2 extends boolean = false>(
    from: Lit<T> | Placeholder<string> | TimeBoundExpr<N1, T>,
    to: Lit<T> | Placeholder<string> | TimeBoundExpr<N2, T>,
  ): Expr<TBool, Or<N, Or<N1, N2>>>;
  /** Shifts forward by a fixed length, or a calendar length counted in the column's zone (decisions/0037). */
  plus(length: DurationInput): Expr<TTime, N>;
  /** Shifts backward by a fixed length, or a calendar length counted in the column's zone (decisions/0037). */
  minus(length: DurationInput): Expr<TTime, N>;
  /** Last day of the calendar month in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  lastDayOfMonth(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** True when the calendar date in `tz` or the column's zone is the last day of its month (S15). */
  isEndOfMonth(options?: { readonly tz?: string }): Expr<TBool, N>;
  /** Shifts by `n` calendar months in `tz` or the column's zone (`addMonths`, S15). */
  addMonths(n: IntOffset, options?: { readonly tz?: string }): Expr<TTime, N>;
  addMonths<N2 extends boolean>(n: IntOffset<N2>, options?: { readonly tz?: string }): Expr<TTime, Or<N, N2>>;
  /** Shifts by `n` calendar days in `tz` or the column's zone (`addDays`, S15). */
  addDays(n: IntOffset, options?: { readonly tz?: string }): Expr<TTime, N>;
  addDays<N2 extends boolean>(n: IntOffset<N2>, options?: { readonly tz?: string }): Expr<TTime, Or<N, N2>>;
  /** First day of the calendar quarter in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  startOfQuarter(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** First day of the calendar month in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  startOfMonth(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** First day of the calendar year in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  startOfYear(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** ISO Monday start of the calendar week in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  startOfWeek(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** Last day of the calendar month in `tz` or the column's zone (alias of `lastDayOfMonth`, `Date32`; requires a zone per S15; decision 0184). */
  endOfMonth(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** ISO Sunday end of the calendar week in `tz` or the column's zone (`Date32`; requires a zone per S15; decision 0184). */
  endOfWeek(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** Last day of the calendar quarter in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  endOfQuarter(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** Last day of the calendar year (Dec 31) in `tz` or the column's zone (`Date32`; requires a zone per S15). */
  endOfYear(options?: { readonly tz?: string }): Expr<TDate, N>;
  /** Shifts by `n` calendar years in `tz` or the column's zone (`addYears`, S15). */
  addYears(n: IntOffset, options?: { readonly tz?: string }): Expr<TTime, N>;
  addYears<N2 extends boolean>(n: IntOffset<N2>, options?: { readonly tz?: string }): Expr<TTime, Or<N, N2>>;
  /** Shifts by `n` calendar weeks in `tz` or the column's zone (`addWeeks`, S15). */
  addWeeks(n: IntOffset, options?: { readonly tz?: string }): Expr<TTime, N>;
  addWeeks<N2 extends boolean>(n: IntOffset<N2>, options?: { readonly tz?: string }): Expr<TTime, Or<N, N2>>;
  readonly dt: {
    /** Truncates down to the start of a bucket. Day-or-coarser steps need `tz` unless the column has a zone (S15). */
    floor(every: DurationInput, options?: { readonly tz?: string }): Expr<TTime, N>;
    /**
     * Elapsed or calendar difference `this - other` as `Float64` in `unit` (`"ns"` to `"w"`, or `"mo"`, `"q"`, `"y"`).
     * Calendar units support optional `tz` per S15; fixed units evaluate elapsed duration and reject `tz`.
     */
    diff(other: Lit<T> | RequiredPlaceholder, unit: "mo" | "q" | "y", options?: { readonly tz?: string }): Expr<TFloat, N>;
    diff<N2 extends boolean>(other: TimeBoundExpr<N2, T>, unit: "mo" | "q" | "y", options?: { readonly tz?: string }): Expr<TFloat, Or<N, N2>>;
    diff(other: Lit<T> | RequiredPlaceholder, unit: TimeDiffUnit): Expr<TFloat, N>;
    diff<N2 extends boolean>(other: TimeBoundExpr<N2, T>, unit: TimeDiffUnit): Expr<TFloat, Or<N, N2>>;
    /**
     * Calendar year (`UInt16`). `year` to `hour` are read in `tz`, else in the column's zone; a time with
     * neither is `E-TYPE`. `minute` and `second` are read in the column's zone,
     * else UTC.
     */
    year(options?: { readonly tz?: string }): Expr<TInt<16, false>, N>;
    /** Calendar month (`1–12`). */
    month(options?: { readonly tz?: string }): Expr<TInt<8, false>, N>;
    /** Day of the month (`1–31`). */
    day(options?: { readonly tz?: string }): Expr<TInt<8, false>, N>;
    /** ISO day of week (`1` = Monday to `7` = Sunday). */
    dayOfWeek(options?: { readonly tz?: string }): Expr<TInt<8, false>, N>;
    /** ISO week number (`1–53`). */
    week(options?: { readonly tz?: string }): Expr<TInt<8, false>, N>;
    /** Calendar quarter (`1–4`). */
    quarter(options?: { readonly tz?: string }): Expr<TInt<8, false>, N>;
    /** Hour of the day (`0–23`). */
    hour(options?: { readonly tz?: string }): Expr<TInt<8, false>, N>;
    /** Minute of the hour (`0–59`). */
    minute(): Expr<TInt<8, false>, N>;
    /** Second of the minute (`0–59`). */
    second(): Expr<TInt<8, false>, N>;
    /** Formats using ClickHouse `formatDateTime` tokens (`%Y-%m-%d`, `%H:%i:%S`, ...). */
    format(pattern: string | RequiredPlaceholder, options?: { readonly tz?: string }): Expr<TStr, N>;
    /** Signed `Int64` Unix epoch timestamp in `"s"` (default), `"ms"`, `"us"`, or `"ns"` (decision 0184). */
    toUnixTimestamp(unit?: UnixTimestampUnit): Expr<TInt<64, true>, N>;
    /** Last day of the calendar month in `tz` or the column's zone (alias of `endOfMonth`, `Date32`; S15, decision 0184). */
    endOfMonth(options?: { readonly tz?: string }): Expr<TDate, N>;
    /** ISO Sunday end of the calendar week in `tz` or the column's zone (alias of `endOfWeek`, `Date32`; S15, decision 0184). */
    endOfWeek(options?: { readonly tz?: string }): Expr<TDate, N>;
  };
}

/**
 * What a `Date` offers (decisions/0037): a date has no time of day and no zone.
 * Its parts read the calendar date, and moving it by whole days or a calendar
 * length gives a `Date`.
 */
export interface DateAccessors<N extends boolean> extends Pick<TimeAccessors<TDate, N>, "inRange"> {
  /** Shifts forward by whole days or a calendar length; any other length is `E-TYPE`. */
  plus(length: DurationInput): Expr<TDate, N>;
  /** Shifts backward by whole days or a calendar length; any other length is `E-TYPE`. */
  minus(length: DurationInput): Expr<TDate, N>;
  /** Last day of the calendar month (`Date` for `Date`, `Date32` for `Date32`). */
  lastDayOfMonth(): Expr<TDate, N>;
  /** True when the date is the last day of its calendar month. */
  isEndOfMonth(): Expr<TBool, N>;
  /** Shifts by `n` calendar months (`addMonths`). */
  addMonths(n: IntOffset): Expr<TDate, N>;
  addMonths<N2 extends boolean>(n: IntOffset<N2>): Expr<TDate, Or<N, N2>>;
  /** Shifts by `n` calendar days (`addDays`). */
  addDays(n: IntOffset): Expr<TDate, N>;
  addDays<N2 extends boolean>(n: IntOffset<N2>): Expr<TDate, Or<N, N2>>;
  /** First day of the calendar quarter (`Date` for `Date`, `Date32` for `Date32`). */
  startOfQuarter(): Expr<TDate, N>;
  /** First day of the calendar month (`Date` for `Date`, `Date32` for `Date32`). */
  startOfMonth(): Expr<TDate, N>;
  /** First day of the calendar year (`Date` for `Date`, `Date32` for `Date32`). */
  startOfYear(): Expr<TDate, N>;
  /** ISO Monday start of the calendar week (`Date32`). */
  startOfWeek(): Expr<TDate, N>;
  /** Last day of the calendar month (alias of `lastDayOfMonth`; `Date` for `Date`, `Date32` for `Date32`; decision 0184). */
  endOfMonth(): Expr<TDate, N>;
  /** ISO Sunday end of the calendar week (`Date32`; decision 0184). */
  endOfWeek(): Expr<TDate, N>;
  /** Last day of the calendar quarter (`Date32`). */
  endOfQuarter(): Expr<TDate, N>;
  /** Last day of the calendar year (`Date32`). */
  endOfYear(): Expr<TDate, N>;
  /** Shifts by `n` calendar years (`addYears`). */
  addYears(n: IntOffset): Expr<TDate, N>;
  addYears<N2 extends boolean>(n: IntOffset<N2>): Expr<TDate, Or<N, N2>>;
  /** Shifts by `n` calendar weeks (`addWeeks`). */
  addWeeks(n: IntOffset): Expr<TDate, N>;
  addWeeks<N2 extends boolean>(n: IntOffset<N2>): Expr<TDate, Or<N, N2>>;
  readonly dt: {
    /** Floors over calendar dates from 1970-01-01 to the instant that date begins at in `tz` (UTC by default, decisions 0069 and 0085). */
    floor(every: DurationInput, options?: { readonly tz?: string }): Expr<TTime, N>;
    /** Date-preserving floor for whole-day or calendar durations anchored at `1970-01-01` (S16). */
    floorDate(every: DurationInput): Expr<TDate, N>;
    /** Calendar difference `this - other` as `Float64` in days (`"d"`), weeks (`"w"`), months (`"mo"`), quarters (`"q"`), or years (`"y"`, decisions 0107, 0171). */
    diff(other: Lit<TDate> | RequiredPlaceholder, unit: "d" | "w" | "mo" | "q" | "y"): Expr<TFloat, N>;
    diff<N2 extends boolean>(other: TimeBoundExpr<N2, TDate>, unit: "d" | "w" | "mo" | "q" | "y"): Expr<TFloat, Or<N, N2>>;
    /** Calendar year (`UInt16`, e.g. 2025). */
    year(): Expr<TInt<16, false>, N>;
    /** Calendar month (`1–12`). */
    month(): Expr<TInt<8, false>, N>;
    /** Day of the month (`1–31`). */
    day(): Expr<TInt<8, false>, N>;
    /** ISO day of week (`1` = Monday to `7` = Sunday). */
    dayOfWeek(): Expr<TInt<8, false>, N>;
    /** ISO week number (`1–53`). */
    week(): Expr<TInt<8, false>, N>;
    /** Calendar quarter (`1–4`). */
    quarter(): Expr<TInt<8, false>, N>;
    /** Formats using ClickHouse `formatDateTime` tokens (`%Y-%m-%d`, ...). */
    format(pattern: string | RequiredPlaceholder): Expr<TStr, N>;
    /** Signed `Int64` Unix epoch timestamp at UTC midnight in `"s"` (default), `"ms"`, `"us"`, or `"ns"` (decision 0184). */
    toUnixTimestamp(unit?: UnixTimestampUnit): Expr<TInt<64, true>, N>;
    /** Last day of the calendar month (alias of `endOfMonth`; `Date` for `Date`, `Date32` for `Date32`; decision 0184). */
    endOfMonth(): Expr<TDate, N>;
    /** ISO Sunday end of the calendar week (alias of `endOfWeek`, `Date32`; decision 0184). */
    endOfWeek(): Expr<TDate, N>;
  };
}

export interface MapAccessors<in out MK extends ValidType, in out MV extends ValidType, out N extends boolean, in out MVNull extends boolean = false> {
  /** Looks up `key` (literal, parameter, or key-typed row expression); NULL when the key is absent or NULL. */
  at(key: Lit<MK> | RequiredPlaceholder | Typed<"row", Peer<MK>, boolean>): Expr<MV, true>;
  /** Array of all keys in the map. */
  keys(): Expr<TArray<MK, false>, N>;
  /** Map accessors namespace (`map.at`, `map.keys`, `map.values`, `map.contains`, `map.len`). */
  readonly map: {
    /** Looks up `key` (literal, parameter, or key-typed row expression); NULL when the key is absent or NULL. */
    at(key: Lit<MK> | RequiredPlaceholder | Typed<"row", Peer<MK>, boolean>): Expr<MV, true>;
    /** Array of all keys in the map (`mapKeys`). */
    keys(): Expr<TArray<MK, false>, N>;
    /** Array of all values in the map (`mapValues`), preserving `Nullable` value nullability (decision 0222). */
    values(): Expr<TArray<MV, MVNull>, N>;
    /** True when the map contains `key` (`mapContains`; NULL when `key` is NULL). */
    contains(key: Lit<MK> | Placeholder<string>): Expr<TBool, N>;
    contains<N2 extends boolean>(key: Typed<"row", Peer<MK>, N2>): Expr<TBool, Or<N, N2>>;
    /** Number of key-value entries in the map (`length`). */
    len(): Expr<TInt<64, false>, N>;
  };
}

export type ArraySumOf<E extends ValidType> =
  [E] extends [TAny] ? TAny :
  E extends TBool ? TInt<64, false> :
  E extends TInt | TFloat | TDecimal ? SumOf<E> :
  never;

export type ArrayFlattenOf<E extends ValidType> =
  [E] extends [TAny] ? TAny :
  E extends TArray<infer Inner, infer IN> ? TArray<Inner, IN> :
  never;

export type ArrayOrderOf<E extends ValidType> =
  [E] extends [TAny] ? TAny :
  E extends OrderableType ? E :
  never;

export type ArrayJoinOf<E extends ValidType> =
  [E] extends [TAny] ? TStr :
  E extends TArray | AnyMap | TTuple | TJson | TOpaque ? TInvalid<"arr.join() requires an Array of scalar elements"> :
  TStr;

export interface ArrayAccessors<E extends ValidType, EN extends boolean, N extends boolean> {
  readonly arr: {
    /** Number of elements in the array. */
    len(): Expr<TInt<64, false>, N>;
    /** One-based, as on the server, and from the end below 0. NULL when out of range, 0 included (empty Array/Map for nested Array/Map elements). */
    at(index: number | bigint | RequiredPlaceholder | Expr<TInt | TAny, boolean>): Expr<E, [E] extends [TArray | AnyMap] ? N : true>;
    /** True when the array contains `value` (`has`; accepts literals, untyped parameters, or element-typed row expressions; decision 0184). */
    contains(value: Lit<E> | Placeholder<string> | Typed<"row", Peer<E>, boolean>): Expr<TBool, N>;
    /** Maps each array element through a typed row callback. */
    map<U extends ValidType, UN extends boolean>(fn: (item: Expr<E, EN>) => Typed<"row", U, UN>): Expr<TArray<U, UN>, N>;
    /** Keeps array elements matching a typed boolean callback. */
    filter(fn: (item: Expr<E, EN>) => BoolValue): Expr<TArray<E, EN>, N>;
    /** True when at least one element satisfies `fn` (`arrayExists`; false on empty arrays). */
    exists(fn: (item: Expr<E, EN>) => BoolValue): Expr<TBool, N>;
    /** True when every element satisfies `fn` (`arrayAll`; true on empty arrays). */
    all(fn: (item: Expr<E, EN>) => BoolValue): Expr<TBool, N>;
    /** Removes duplicate elements (and NULLs, matching ClickHouse `arrayDistinct`) while keeping first-seen order. */
    distinct(): Expr<TArray<E, false>, N>;
    /** Sorts elements in ascending (`arraySort`, default) or descending (`arrayReverseSort`) order, NULLs last (S2). */
    sort(options?: { readonly dir?: "asc" | "desc" }): Expr<TArray<E, EN>, N>;
    /** Flattens a nested `Array(Array(T))` into `Array(T)` (`arrayFlatten`). */
    flatten(): Expr<ArrayFlattenOf<E>, N>;
    /** Sum of elements in a numeric or Bool array (`0` when empty; ignores NULL elements). */
    sum(): Expr<ArraySumOf<E>, N>;
    /** Joins string/enum/int/bool scalar array elements with `separator` (default `""`, skipping NULL elements; `arrayStringConcat`). */
    join(separator?: string | RequiredPlaceholder): Val<"row", ArrayJoinOf<E>, N>;
    /** Reverses element order (`arrayReverse`). */
    reverse(): Expr<TArray<E, EN>, N>;
    /** 1-based slice (negative `offset` counts from the end; optional `length`; `arraySlice`). */
    slice(
      offset: number | bigint | RequiredPlaceholder | Expr<TInt | TAny, boolean>,
      length?: number | bigint | RequiredPlaceholder | Expr<TInt | TAny, boolean>,
    ): Expr<TArray<E, EN>, N>;
    /** 1-based index of the first element matching `value`, or `0` when absent (`indexOf`). */
    indexOf(value: Lit<E> | RequiredPlaceholder | Typed<"row", Peer<E>, boolean>): Expr<TInt<64, false>, N>;
    /** Minimum non-NULL, non-NaN element (`NULL` on empty or all-NULL arrays; S3, S4). */
    min(): Expr<ArrayOrderOf<E>, true>;
    /** Maximum non-NULL, non-NaN element (`NULL` on empty or all-NULL arrays; S3, S4). */
    max(): Expr<ArrayOrderOf<E>, true>;
  };
}

export type JsonPathNull<U extends ValidType, UN extends boolean> =
  U extends TArray | AnyMap | TTuple | TJson | TOpaque ? UN : true;

export interface JsonAccessors<N extends boolean> {
  /** Extracts a typed subcolumn along a dot-separated identifier path (L8-validated; NULL when absent for scalar types). */
  jsonPath<U extends ValidType, UN extends boolean>(path: string, type: TypeSpec<U, UN>): Expr<U, JsonPathNull<U, UN>>;
  /** True when the dot-separated identifier path exists in the JSON document (`JSONHas`, L8-validated). */
  jsonHas(path: string): Expr<TBool, N>;
  /** Keys of the JSON object at root or at dot-separated `path` (`JSONExtractKeys`, L8-validated; `[]` when absent or NULL). */
  jsonKeys(path?: string): Expr<TArray<TStr, false>, false>;
}

type TupleIdx1 = [
  never, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
];

type TupleNext1 = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
  17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
];

export type TupleValidIndex<Items extends readonly ColType[]> =
  number extends Items["length"]
    ? number
    : { readonly [K in keyof Items]: K extends keyof TupleNext1 ? TupleNext1[K] : number }[number];

export type TupleElemType<Items extends readonly ColType[], I extends number> =
  I extends keyof TupleIdx1
    ? TupleIdx1[I] extends keyof Items
      ? Items[TupleIdx1[I]] extends ColType<infer T, boolean> ? T : TAny
      : TAny
    : TAny;

export type TupleElemNull<Items extends readonly ColType[], I extends number> =
  I extends keyof TupleIdx1
    ? TupleIdx1[I] extends keyof Items
      ? Items[TupleIdx1[I]] extends ColType<ValidType, infer IN> ? IN : boolean
      : boolean
    : boolean;

export type TupleFieldKey<Fields extends Readonly<Record<string, ColType>>> =
  string extends keyof Fields ? string : keyof Fields & string;

export type TupleFieldType<Fields extends Readonly<Record<string, ColType>>, Name extends string> =
  string extends keyof Fields
    ? TAny
    : Name extends keyof Fields ? Fields[Name]["dtype"] : TAny;

export type TupleFieldNull<Fields extends Readonly<Record<string, ColType>>, Name extends string> =
  string extends keyof Fields
    ? boolean
    : Name extends keyof Fields ? Fields[Name]["nullable"] : boolean;

/** ClickHouse `tupleElement` keeps `Array` and `Map` elements non-nullable (`[]`/`{}`) even on `Nullable(Tuple(...))` (S8, decision 0222). */
export type TupleElemResultNull<T extends ValidType, EN extends boolean, OuterNull extends boolean> =
  [T] extends [TArray | AnyMap] ? false : Or<OuterNull, EN>;

export interface TupleAccessors<
  Items extends readonly ColType[],
  N extends boolean,
  Fields extends Readonly<Record<string, ColType>> = Readonly<Record<string, ColType>>,
> {
  /** 1-based positional element lookup (`tupleElement(col, index)`), preserving element dtype and S8 nullability (Array/Map stay non-nullable on `Nullable(Tuple)`). */
  tupleAt<I extends TupleValidIndex<Items>>(
    index: I,
  ): Expr<TupleElemType<Items, I>, TupleElemResultNull<TupleElemType<Items, I>, TupleElemNull<Items, I>, N>>;
  /** Named field lookup on a named ClickHouse `Tuple(a T1, b T2)` (`tupleElement(col, 'field')`, L8-validated; Array/Map stay non-nullable on `Nullable(Tuple)`). */
  tupleField<const Name extends TupleFieldKey<Fields>>(
    field: Name,
  ): Expr<TupleFieldType<Fields, Name>, TupleElemResultNull<TupleFieldType<Fields, Name>, TupleFieldNull<Fields, Name>, N>>;
}

/** Accessors offered when the type is not known statically. */
export interface DynamicAccessors extends Omit<StringAccessors<boolean>, "dt">, JsonAccessors<boolean> {
  readonly is: { readonly [label: string]: Expr<TBool, boolean> };
  inRange(
    from: string | Date | DateValue | InstantValue | Placeholder<string> | TimeBoundExpr,
    to: string | Date | DateValue | InstantValue | Placeholder<string> | TimeBoundExpr,
  ): Expr<TBool, boolean>;
  at(key: string | number | RequiredPlaceholder | RowValue): Expr<TAny, true>;
  readonly map: MapAccessors<TAny, TAny, boolean, boolean>["map"];
  readonly arr: ArrayAccessors<TAny, boolean, boolean>["arr"];
  tupleAt(index: number): Expr<TAny, boolean>;
  tupleField(field: string): Expr<TAny, boolean>;
  lastDayOfMonth(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  isEndOfMonth(options?: { readonly tz?: string }): Expr<TBool, boolean>;
  addMonths(n: IntOffset<boolean>, options?: { readonly tz?: string }): Expr<TAny, boolean>;
  addDays(n: IntOffset<boolean>, options?: { readonly tz?: string }): Expr<TAny, boolean>;
  startOfQuarter(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  startOfMonth(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  startOfYear(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  startOfWeek(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  endOfMonth(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  endOfWeek(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  endOfQuarter(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  endOfYear(options?: { readonly tz?: string }): Expr<TDate, boolean>;
  addYears(n: IntOffset<boolean>, options?: { readonly tz?: string }): Expr<TAny, boolean>;
  addWeeks(n: IntOffset<boolean>, options?: { readonly tz?: string }): Expr<TAny, boolean>;
  readonly dt: TimeAccessors<TTime, boolean>["dt"] & Pick<DateAccessors<boolean>["dt"], "floorDate"> & StringAccessors<boolean>["dt"];
}

// ---- Assembly ---------------------------------------------------------------

type IfRow<K extends Kind, X> = K extends "agg" ? unknown : X;

type OpsFor<K extends Kind, T extends ValidType, N extends boolean> =
  [T] extends [TAny]
    ? NumericOps<K, TAny, N> & OrderOps<K, TAny, N> & BoolOps<K, N> & FloatOps<K, N> &
      IfRow<K, NumericKernels<TAny> & OrderKernels<TAny> & StringKernels & DynamicAccessors>
  : T extends TFloat
    ? NumericOps<K, TFloat, N> & OrderOps<K, TFloat, N> & FloatOps<K, N> &
      IfRow<K, NumericKernels<TFloat> & OrderKernels<TFloat>>
  : T extends TInt | TDecimal
    ? NumericOps<K, T, N> & OrderOps<K, T, N> & IfRow<K, NumericKernels<T> & OrderKernels<T>>
  : T extends TBool
    ? BoolOps<K, N> & IfRow<K, BoolKernels>
  : T extends TStr<infer H, infer B>
    ? OrderOps<K, TStr<H, B>, N> & IfRow<K, OrderKernels<TStr<H, B>> & StringKernels & StringAccessors<N> & JsonAccessors<N> & (string extends H ? unknown : EnumAccessors<H, N>)>
  : T extends TEnum<infer L>
    ? IfRow<K, StringKernels & EnumAccessors<L, N>>
  : T extends TDate
    ? OrderOps<K, T, N> & IfRow<K, OrderKernels<T> & DateAccessors<N>>
  : T extends TTime
    ? OrderOps<K, T, N> & IfRow<K, OrderKernels<T> & TimeAccessors<T, N>>
  : T extends { readonly t: "map"; readonly key: infer MK extends ValidType; readonly value: infer MV extends ValidType; readonly valueNullable: infer MVN extends boolean }
    ? IfRow<K, MapAccessors<MK, MV, N, MVN>>
  : T extends TArray<infer E, infer EN>
    ? IfRow<K, ArrayAccessors<E, EN, N>>
  : T extends TJson
    ? IfRow<K, JsonAccessors<N>>
  : T extends TTuple<infer Items, infer Fields>
    ? IfRow<K, TupleAccessors<Items, N, Fields>>
  : T extends TH3Index
    ? OrderOps<K, TH3Index, N> & IfRow<K, OrderKernels<TH3Index>>
  : T extends TOpaque
    ? IfRow<K, JsonAccessors<N>>
  : unknown;

/** Sort-key helpers on row expressions: `r.col.asc()`, `r.col.desc({ nulls: "first" })` (§5.2, decision 0080). */
export interface SortOps {
  asc(options?: SortKeyOptions): SortKeySpec<RowValue>;
  desc(options?: SortKeyOptions): SortKeySpec<RowValue>;
}

type AggOrConst<T extends ValidType = ValidType, N extends boolean = boolean> = Typed<"agg" | "scalar", T, N> | ConstTyped<T, N>;
type BoolAggOrConst = Typed<"agg" | "scalar", TBool | TAny, boolean> | ConstTyped<TBool | TAny, boolean>;

// ---- Nominal expression sub-interfaces (decision 0236) ----------------------
//
// Exposes named interfaces in vanilla TypeScript and TS 7 (tsgo, where ts-plugin
// cannot load) instead of expanding 7- to 8-way anonymous mixin intersections,
// while preserving full structural and `Equal<...>` compatibility via `Val`/`Expr`/`Agg`.

/** Nominal per-row integer expression. */
export interface RowIntExpr<T extends TInt = TInt, N extends boolean = boolean>
  extends CoreOps<"row", T, N>, NumericOps<"row", T, N>, OrderOps<"row", T, N>, NumericKernels<T>, OrderKernels<T>, CommonKernels<T, N>, SortOps {}

/** Nominal per-row float expression (`Float32` / `Float64`). */
export interface RowFloatExpr<N extends boolean = boolean>
  extends CoreOps<"row", TFloat, N>, NumericOps<"row", TFloat, N>, OrderOps<"row", TFloat, N>, FloatOps<"row", N>, NumericKernels<TFloat>, OrderKernels<TFloat>, CommonKernels<TFloat, N>, SortOps {}

/** Nominal per-row decimal expression. */
export interface RowDecimalExpr<N extends boolean = boolean>
  extends CoreOps<"row", TDecimal, N>, NumericOps<"row", TDecimal, N>, OrderOps<"row", TDecimal, N>, NumericKernels<TDecimal>, OrderKernels<TDecimal>, CommonKernels<TDecimal, N>, SortOps {}

/** Nominal per-row boolean expression. */
export interface RowBoolExpr<N extends boolean = boolean>
  extends CoreOps<"row", TBool, N>, BoolOps<"row", N>, BoolKernels, CommonKernels<TBool, N>, SortOps {}

/** Nominal per-row string expression. */
export interface RowStringExpr<T extends TStr<string, string> = TStr, N extends boolean = boolean>
  extends CoreOps<"row", T, N>, OrderOps<"row", T, N>, OrderKernels<T>, StringKernels, StringAccessors<N>, JsonAccessors<N>, CommonKernels<T, N>, SortOps {}

/** Nominal per-row hinted string expression (carrying closed/hinted value labels). */
export interface RowHintedStringExpr<H extends string = string, B extends string = "", N extends boolean = boolean>
  extends RowStringExpr<TStr<H, B>, N>, EnumAccessors<H, N> {}

/** Nominal per-row date expression (`Date` / `Date32`). */
export interface RowDateExpr<N extends boolean = boolean>
  extends CoreOps<"row", TDate, N>, OrderOps<"row", TDate, N>, OrderKernels<TDate>, DateAccessors<N>, CommonKernels<TDate, N>, SortOps {}

/** Nominal per-row timestamp expression (`DateTime` / `DateTime64`). */
export interface RowTimeExpr<N extends boolean = boolean>
  extends CoreOps<"row", TTime, N>, OrderOps<"row", TTime, N>, OrderKernels<TTime>, TimeAccessors<TTime, N>, CommonKernels<TTime, N>, SortOps {}

/** Nominal aggregate integer expression. */
export interface AggIntExpr<T extends TInt = TInt, N extends boolean = boolean>
  extends CoreOps<"agg", T, N>, NumericOps<"agg", T, N>, OrderOps<"agg", T, N>, AggOps<T, N> {}

/** Nominal aggregate float expression. */
export interface AggFloatExpr<N extends boolean = boolean>
  extends CoreOps<"agg", TFloat, N>, NumericOps<"agg", TFloat, N>, OrderOps<"agg", TFloat, N>, FloatOps<"agg", N>, AggOps<TFloat, N> {}

/** Nominal aggregate decimal expression. */
export interface AggDecimalExpr<N extends boolean = boolean>
  extends CoreOps<"agg", TDecimal, N>, NumericOps<"agg", TDecimal, N>, OrderOps<"agg", TDecimal, N>, AggOps<TDecimal, N> {}

/** Nominal aggregate boolean expression. */
export interface AggBoolExpr<N extends boolean = boolean>
  extends CoreOps<"agg", TBool, N>, BoolOps<"agg", N>, AggOps<TBool, N> {}

/** Nominal aggregate string expression. */
export interface AggStringExpr<T extends TStr<string, string> = TStr, N extends boolean = boolean>
  extends CoreOps<"agg", T, N>, OrderOps<"agg", T, N>, AggOps<T, N> {}

/** Nominal aggregate date expression. */
export interface AggDateExpr<N extends boolean = boolean>
  extends CoreOps<"agg", TDate, N>, OrderOps<"agg", TDate, N>, AggOps<TDate, N> {}

/** Nominal aggregate timestamp expression. */
export interface AggTimeExpr<N extends boolean = boolean>
  extends CoreOps<"agg", TTime, N>, OrderOps<"agg", TTime, N>, AggOps<TTime, N> {}

export type Val<K extends Kind, T extends DType, N extends boolean> =
  [T] extends [TInvalid<infer Msg>]
    ? InvalidVal<Msg>
    : T extends ValidType
      ? [K] extends ["row"]
        ? [T] extends [TAny]
          ? CoreOps<"row", TAny, N> & OpsFor<"row", TAny, N> & CommonKernels<TAny, N> & SortOps
          : T extends TFloat ? RowFloatExpr<N>
          : T extends TInt ? RowIntExpr<T, N>
          : T extends TDecimal ? RowDecimalExpr<N>
          : T extends TBool ? RowBoolExpr<N>
          : T extends TStr<infer H, infer B>
            ? string extends H ? RowStringExpr<TStr<H, B>, N> : RowHintedStringExpr<H, B, N>
          : T extends TDate ? RowDateExpr<N>
          : T extends TTime ? RowTimeExpr<N>
          : CoreOps<"row", T, N> & OpsFor<"row", T, N> & CommonKernels<T, N> & SortOps
        : [K] extends ["agg"]
          ? [T] extends [TAny]
            ? CoreOps<"agg", TAny, N> & OpsFor<"agg", TAny, N> & AggOps<TAny, N>
            : T extends TFloat ? AggFloatExpr<N>
            : T extends TInt ? AggIntExpr<T, N>
            : T extends TDecimal ? AggDecimalExpr<N>
            : T extends TBool ? AggBoolExpr<N>
            : T extends TStr<string, string> ? AggStringExpr<T, N>
            : T extends TDate ? AggDateExpr<N>
            : T extends TTime ? AggTimeExpr<N>
            : CoreOps<"agg", T, N> & OpsFor<"agg", T, N> & AggOps<T, N>
          : CoreOps<K, T, N> & OpsFor<K, T, N> & (K extends "row" ? CommonKernels<T, N> & SortOps : K extends "agg" ? AggOps<T, N> : unknown)
      : never;

/** A per-row expression. */
export type Expr<T extends ValidType = ValidType, N extends boolean = boolean> = Val<"row", T, N>;

/** A reduction, or an arithmetic composite of reductions. */
export type Agg<T extends ValidType = ValidType, N extends boolean = boolean> = Val<"agg", T, N>;

interface LitAggCoreOps<T extends ValidType, N extends boolean> {
  eq<N2 extends boolean>(other: Typed<"agg", Peer<T>, N2>): Val<"agg", TBool, Or<N, N2>>;
  eqNullSafe(other: Typed<"agg", Peer<T>, boolean>): Val<"agg", TBool, false>;
  ne<N2 extends boolean>(other: Typed<"agg", Peer<T>, N2>): Val<"agg", TBool, Or<N, N2>>;
  fillNull<T2 extends FillNullPeer<T>, N2 extends boolean>(value: Typed<"agg", T2, N2>): Val<"agg", FillNullDType<T, T2>, N2>;
  nullIf(sentinel: T extends ScalarCastType ? Typed<"agg", Peer<T>, boolean> : never): Val<"agg", T, true>;
}

interface LitAggOrderOps<T extends ValidType, N extends boolean> {
  lt<N2 extends boolean>(other: Typed<"agg", OrderPeer<T>, N2>): Val<"agg", TBool, Or<N, N2>>;
  le<N2 extends boolean>(other: Typed<"agg", OrderPeer<T>, N2>): Val<"agg", TBool, Or<N, N2>>;
  gt<N2 extends boolean>(other: Typed<"agg", OrderPeer<T>, N2>): Val<"agg", TBool, Or<N, N2>>;
  ge<N2 extends boolean>(other: Typed<"agg", OrderPeer<T>, N2>): Val<"agg", TBool, Or<N, N2>>;
}

interface LitAggNumericOps<T extends NumLike, N extends boolean> {
  add<T2 extends NumLike, N2 extends boolean>(other: Typed<"agg", T2, N2>): Val<"agg", Arith<"add", T, T2>, Or<N, N2>>;
  sub<T2 extends NumLike, N2 extends boolean>(other: Typed<"agg", T2, N2>): Val<"agg", Arith<"sub", T, T2>, Or<N, N2>>;
  rsub<T2 extends NumLike, N2 extends boolean>(lhs: Typed<"agg", T2, N2>): Val<"agg", Arith<"sub", T2, T>, Or<N, N2>>;
  mul<T2 extends NumLike, N2 extends boolean>(other: Typed<"agg", T2, N2>): Val<"agg", Arith<"mul", T, T2>, Or<N, N2>>;
  div<T2 extends NumLike, N2 extends boolean>(other: Typed<"agg", T2, N2>): Val<"agg", Quotient<T, T2>, QuotientNull<Quotient<T, T2>, Or<N, N2>>>;
  rdiv<T2 extends NumLike, N2 extends boolean>(lhs: Typed<"agg", T2, N2>): Val<"agg", Quotient<T2, T>, QuotientNull<Quotient<T2, T>, Or<N, N2>>>;
  divOrNull<T2 extends NumLike>(den: Typed<"agg", T2, boolean>): Val<"agg", Quotient<T, T2>, true>;
  divOrZero<T2 extends NumLike>(den: Typed<"agg", T2, boolean>): Val<"agg", Quotient<T, T2>, false>;
  floordiv(other: Typed<"agg", Divisor<T>, boolean>): Val<"agg", FloorQuotient<T>, true>;
  mod(other: Typed<"agg", Divisor<T>, boolean>): Val<"agg", Remainder<T>, true>;
  pow<N2 extends boolean>(exponent: Typed<"agg", NumLike, N2>): Val<"agg", FloatOf<T>, Or<N, N2>>;
}

interface LitAggBoolOps<N extends boolean> {
  and<N2 extends boolean>(other: Typed<"agg", TBool | TAny, N2>): Val<"agg", TBool, Or<N, N2>>;
  or<N2 extends boolean>(other: Typed<"agg", TBool | TAny, N2>): Val<"agg", TBool, Or<N, N2>>;
}

type LitAggOps<T extends ValidType, N extends boolean> =
  LitAggCoreOps<T, N> &
  ([T] extends [TAny]
    ? LitAggNumericOps<TAny, N> & LitAggOrderOps<TAny, N> & LitAggBoolOps<N>
    : T extends TFloat | TInt | TDecimal
      ? LitAggNumericOps<T, N> & LitAggOrderOps<T, N>
    : T extends TBool
      ? LitAggBoolOps<N>
    : T extends TStr<string, string> | TDate | TTime
      ? LitAggOrderOps<T, N>
    : unknown);

/**
 * A row-independent constant expression returned by `lit(value, type)`, typed `param(name, type)`,
 * `ago()`, `agoDate()`, and `now()` (decisions 0202, 0203).
 * Assignable to `Expr<T, N>` (so ternaries like `cond ? r.col : param("x", t.Float64)` collapse cleanly to `Expr<T, N>`)
 * while also composing with aggregate reductions (`Agg`) on either side.
 */
export type LitExpr<T extends ValidType = ValidType, N extends boolean = boolean> = LitAggOps<T, N> & Expr<T, N> & ConstExpr;

// ---- Free-standing constructors ---------------------------------------------

export declare const lawColumns: unique symbol;

/** A law as a user writes it. `K` names the columns it mentions, so `expect` can check them against the schema. */
export interface LawSpec<K extends string = never> {
  readonly law: Law;
  readonly [lawColumns]?: K;
}

export declare const law: {
  /** No two rows share these keys. At least one key. */
  unique<const K extends string>(...keys: readonly [K, ...K[]]): LawSpec<K>;
  /** These columns hold no NULL. At least one column. */
  notNull<const K extends string>(...columns: readonly [K, ...K[]]): LawSpec<K>;
  /** `checkCausal` passes (§8.2). Optional `allowLookahead` lists output columns permitted to read future rows; `recordedAsOf` and `vintagePolicy` configure dual-clock `recordedAt` enforcement (decisions 0099, 0159). */
  causal<const K extends string = never>(options?: {
    readonly granularity?: "time" | "sequence";
    readonly allowLookahead?: readonly K[];
    readonly recordedAsOf?: K;
    readonly vintagePolicy?: "strict" | "allowBackfill";
  }): LawSpec<K>;
  /** Every non-NULL value of `column` lies within `[lo, hi]` (inclusive unless `minExclusive`/`maxExclusive` is true). Supports numbers, bigints, Dates, ISO timestamps/dates, Strings, and one-sided bounds (`null`/`undefined` or `{ min?, max? }`). */
  between<const K extends string>(
    column: K,
    lo: LawBetweenInput,
    hi: LawBetweenInput,
    options?: BetweenOptions,
  ): LawSpec<K>;
  between<const K extends string>(
    column: K,
    bounds:
      | {
          readonly min: LawBetweenInput;
          readonly max?: LawBetweenInput;
          readonly minExclusive?: boolean;
          readonly maxExclusive?: boolean;
        }
      | {
          readonly min?: LawBetweenInput;
          readonly max: LawBetweenInput;
          readonly minExclusive?: boolean;
          readonly maxExclusive?: boolean;
        },
  ): LawSpec<K>;
  /** Every non-NULL value of `column` belongs to the closed literal set `values` (validated non-empty at runtime, decision 0191). */
  in<const K extends string>(column: K, values: readonly LawInInput[]): LawSpec<K>;
  /** Every non-NULL value of `column` matches RE2 regex `pattern`. */
  matches<const K extends string>(column: K, pattern: string): LawSpec<K>;
};

/**
 * The number of rows, as a reduction: `.agg(() => ({ n: count() }))`. A free
 * function because a method on the column record would share a namespace
 * with column names (L2).
 */
export declare function count(): Agg<TInt<64, false>, false>;

/**
 * Build a frozen reusable window specification (`WindowSpec`) shared across `.over(w)`, `.cum(w)`, `.roll(w)`,
 * `.shift`/`.lag`/`.lead`/`.diff`/`.pctChange`, and bound ranking helpers `w.rowNumber()` / `w.rank()` / `w.ntile(n)` / … (decision 0189).
 */
export declare function window(options?: WindowPartitionOptions): WindowSpec<"partition">;
export declare function window(options: RollOptions): WindowSpec<"roll">;

/**
 * A row's place in the order of its partition, from 1: window kernels under `over` (decision 0065), free functions for the reason
 * `count()` is one. `rowNumber` numbers every row, so its order must be total within the partition (S1). `rank` gives the rows
 * that tie in the order one rank, the place of the first of them, and `denseRank` the number of distinct places before them and 1:
 * neither depends on how tied rows are taken. The order is the one given, or the frame's event time and tie-break (§8.5). Passing
 * `{ by }` or a `WindowSpec` scopes the ranking in a single call, returning a row `Expr` directly (decision 0189). Under any other
 * scope, without one, and with a combinator, `E-COMBO` (decision 0073).
 */
export declare function rowNumber(options?: { readonly by?: never; readonly orderBy?: OrderSpec }): Agg<TInt<64, false>, false>;
export declare function rowNumber(options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec }): Expr<TInt<64, false>, false>;
export declare function rowNumber(spec: WindowSpec<"partition">): Expr<TInt<64, false>, false>;
export declare function rank(options?: { readonly by?: never; readonly orderBy?: OrderSpec }): Agg<TInt<64, false>, false>;
export declare function rank(options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec }): Expr<TInt<64, false>, false>;
export declare function rank(spec: WindowSpec<"partition">): Expr<TInt<64, false>, false>;
export declare function denseRank(options?: { readonly by?: never; readonly orderBy?: OrderSpec }): Agg<TInt<64, false>, false>;
export declare function denseRank(options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec }): Expr<TInt<64, false>, false>;
export declare function denseRank(spec: WindowSpec<"partition">): Expr<TInt<64, false>, false>;
/** Assigns ordered partition rows into `n` roughly equal 1-based buckets (`ntile(n) OVER (...)`); requires positive integer `n >= 1` and total order. */
export declare function ntile(n: number, options?: { readonly by?: never; readonly orderBy?: OrderSpec }): Agg<TInt<64, false>, false>;
export declare function ntile(n: number, options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec }): Expr<TInt<64, false>, false>;
export declare function ntile(n: number, spec: WindowSpec<"partition">): Expr<TInt<64, false>, false>;
/** Relative rank `(rank - 1) / (partitionRows - 1)` in `[0, 1]` as `Float64` (`0` for 1-row partitions). */
export declare function percentRank(options?: { readonly by?: never; readonly orderBy?: OrderSpec }): Agg<TFloat, false>;
export declare function percentRank(options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec }): Expr<TFloat, false>;
export declare function percentRank(spec: WindowSpec<"partition">): Expr<TFloat, false>;
/** Cumulative distribution `peersOrBefore / partitionRows` in `(0, 1]` as `Float64`. */
export declare function cumeDist(options?: { readonly by?: never; readonly orderBy?: OrderSpec }): Agg<TFloat, false>;
export declare function cumeDist(options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec }): Expr<TFloat, false>;
export declare function cumeDist(spec: WindowSpec<"partition">): Expr<TFloat, false>;
/** Value of `expr` at the 1-based `n`-th row of the full partition window (`NULL` if `n > partitionRows` or that row is `NULL`). */
export declare function nthValue<T extends ValidType>(
  expr: Typed<"row", T, boolean>,
  n: number,
  options?: { readonly by?: never; readonly orderBy?: OrderSpec },
): Agg<T, true>;
export declare function nthValue<T extends ValidType>(
  expr: Typed<"row", T, boolean>,
  n: number,
  options: { readonly by: ColumnRef | readonly ColumnRef[]; readonly orderBy?: OrderSpec },
): Expr<T, true>;
export declare function nthValue<T extends ValidType>(
  expr: Typed<"row", T, boolean>,
  n: number,
  spec: WindowSpec<"partition">,
): Expr<T, true>;

/** Timestamp expression accepted by `windowFunnel()` (`DateTime`, `DateTime64`, `Date`, `Date32`, or integer timestamp, decision 0193). */
export type WindowFunnelTimestamp = Typed<"row", TTime | TDate | TInt | TAny, boolean>;

/** Options record accepted by `windowFunnel({ window, on?, conditions, mode? })` (decision 0193). */
export interface WindowFunnelOptions {
  /** Sliding funnel window: fixed duration (e.g. `"1h"`, `"30m"`) for temporal timestamps, or non-negative integer units. */
  readonly window: FixedDurationInput | number;
  /** Event timestamp expression or column name. Defaults to the frame's `eventTime` role when omitted. */
  readonly on?: WindowFunnelTimestamp | ColumnRef;
  /** Ordered sequence of 1 to 32 boolean step conditions. */
  readonly conditions: readonly [BoolValue, ...BoolValue[]] | readonly BoolValue[];
  /** Optional ClickHouse matching mode (`"default"`, `"strict_deduplication"`, `"strict_order"`, `"strict_increase"`, or `"strict_once"`). */
  readonly mode?: "default" | WindowFunnelMode;
}

/**
 * Typed ClickHouse `windowFunnel` conversion funnel reduction (`UInt8` max step reached, `0` on empty groups, decision 0193).
 * Accepts either positional `windowFunnel(window, ts, cond1, ...conds)` or an options record `{ window, on?, conditions, mode? }`
 * (defaulting `on` to the frame's `eventTime` role when omitted). Compiles without opaque `aggFn` escapes and loads in safe mode (L11).
 */
export declare function windowFunnel(
  window: FixedDurationInput | number,
  ts: WindowFunnelTimestamp,
  cond1: BoolValue,
  ...rest: readonly BoolValue[]
): Agg<TInt<8, false>, false>;
export declare function windowFunnel(options: WindowFunnelOptions): Agg<TInt<8, false>, false>;

/** Types that support inequality ordering (`greatest` / `least`). */
export type OrderableType = TInt | TFloat | TDecimal | TStr<string, string> | TDate | TTime | TAny;

/** First non-NULL value across two or more expressions, literals, or untyped parameters (`coalesce`). Nullable only when every argument can be NULL; preserves lossless numeric widening (decision 0222). */
export declare function coalesce<
  K extends Kind,
  T extends ValidType,
  N1 extends boolean,
  const Rest extends readonly [
    Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, Peer<NoInfer<T>>, boolean> | ConstTyped<Peer<NoInfer<T>>, boolean> | null,
    ...(Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, Peer<NoInfer<T>>, boolean> | ConstTyped<Peer<NoInfer<T>>, boolean> | null)[],
  ],
>(first: Typed<K, T, N1>, ...rest: Rest): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, AndBool<N1, AllNull<Rest>>>;
export declare function coalesce<
  K extends Kind,
  T extends ValidType,
  const Rest extends readonly (Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, Peer<NoInfer<T>>, boolean> | ConstTyped<Peer<NoInfer<T>>, boolean> | null)[],
>(
  first: Lit<NoInfer<T>> | RequiredPlaceholder,
  second: Typed<K, T, boolean>,
  ...rest: Rest
): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, false>;
export declare function coalesce<
  K extends Kind,
  T extends ValidType,
  N2 extends boolean,
  const Rest extends readonly (Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, Peer<NoInfer<T>>, boolean> | ConstTyped<Peer<NoInfer<T>>, boolean> | null)[],
>(first: Lit<NoInfer<T>> | RequiredPlaceholder | null, second: Typed<K, T, N2>, ...rest: Rest): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, AndBool<N2, AllNull<Rest>>>;

type IsSingleCol<S extends Schema> =
  [keyof S & string] extends [never]
    ? false
    : true extends { readonly [P in keyof S & string]: [Exclude<keyof S & string, P>] extends [never] ? false : true }[keyof S & string]
      ? false
      : true;

/** A frame whose static schema has a single column (or dynamic schema), accepted by `subquery()`. */
export type SingleColFrame<S extends Schema = Schema> =
  (Frame<S> | LocalFrame<S>) & (IsSingleCol<S> extends true ? unknown : never);

/** Value type of a single-column frame's column. */
export type SingleColType<S extends Schema> = S[keyof S & string]["dtype"];

/** Embed an uncorrelated single-column scalar subquery proved to return at most one row (NULL when empty). */
export declare function subquery<S extends Schema>(frame: SingleColFrame<S>): Val<"scalar", SingleColType<S>, true>;

/** Maximum value across two or more ordered expressions, literals, or untyped parameters; propagates NULL and float NaN; preserves lossless numeric widening (decision 0222). */
export declare function greatest<
  K extends Kind,
  T extends OrderableType,
  N1 extends boolean,
  const Rest extends readonly [
    Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, OrderPeer<NoInfer<T>>, boolean> | ConstTyped<OrderPeer<NoInfer<T>>, boolean>,
    ...(Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, OrderPeer<NoInfer<T>>, boolean> | ConstTyped<OrderPeer<NoInfer<T>>, boolean>)[],
  ],
>(first: Typed<K, T, N1>, ...rest: Rest): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, Or<N1, AnyPartNull<Rest>>>;
export declare function greatest<
  K extends Kind,
  T extends OrderableType,
  N2 extends boolean,
  const Rest extends readonly (Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, OrderPeer<NoInfer<T>>, boolean> | ConstTyped<OrderPeer<NoInfer<T>>, boolean>)[],
>(first: Lit<NoInfer<T>> | RequiredPlaceholder, second: Typed<K, T, N2>, ...rest: Rest): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, Or<N2, AnyPartNull<Rest>>>;

/** Minimum value across two or more ordered expressions, literals, or untyped parameters; propagates NULL and float NaN; preserves lossless numeric widening (decision 0222). */
export declare function least<
  K extends Kind,
  T extends OrderableType,
  N1 extends boolean,
  const Rest extends readonly [
    Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, OrderPeer<NoInfer<T>>, boolean> | ConstTyped<OrderPeer<NoInfer<T>>, boolean>,
    ...(Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, OrderPeer<NoInfer<T>>, boolean> | ConstTyped<OrderPeer<NoInfer<T>>, boolean>)[],
  ],
>(first: Typed<K, T, N1>, ...rest: Rest): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, Or<N1, AnyPartNull<Rest>>>;
export declare function least<
  K extends Kind,
  T extends OrderableType,
  N2 extends boolean,
  const Rest extends readonly (Lit<NoInfer<T>> | RequiredPlaceholder | Typed<PeerKind<K>, OrderPeer<NoInfer<T>>, boolean> | ConstTyped<OrderPeer<NoInfer<T>>, boolean>)[],
>(first: Lit<NoInfer<T>> | RequiredPlaceholder, second: Typed<K, T, N2>, ...rest: Rest): Val<CombinePartsKind<K, Rest>, CommonPartsDType<T, Rest>, Or<N2, AnyPartNull<Rest>>>;

/** Ascending sort key for `sortBy` and `orderBy`: `asc("col")`, `asc(r.x, { nulls: "first" })` (§5.2, decision 0080). */
export declare function asc<const K extends ColumnRef>(by: K, options?: SortKeyOptions): SortKeySpec<K>;
/** Descending sort key for `sortBy` and `orderBy`: `desc("col")`, `desc(r.x, { nulls: "first" })` (§5.2, decision 0080). */
export declare function desc<const K extends ColumnRef>(by: K, options?: SortKeyOptions): SortKeySpec<K>;

/** Value accepted by `lit(value, type)`: `null` is permitted only for scalar types (S8, decision 0222). */
export type LitInput<T extends ValidType> = T extends ScalarCastType ? Lit<T> | null : Lit<T>;

/** Unambiguous 1-arg scalar literals (decision 0233), plus 2-arg typed `lit(value, type)` / `lit(null, type)` (decisions 0136, 0202, 0222). */
export declare function lit(value: string): LitExpr<TStr, false>;
export declare function lit(value: boolean): LitExpr<TBool, false>;
export declare function lit(value: bigint): LitExpr<TInt<64, true>, false>;
export declare function lit(value: number): LitExpr<TFloat, false>;
export declare function lit(value: Date): LitExpr<TTime, false>;
export declare function lit(value: DateValue): LitExpr<TDate, false>;
export declare function lit(value: InstantValue): LitExpr<TTime, false>;
export declare function lit(value: DecimalValue): LitExpr<TDecimal, false>;
export declare function lit<T extends ValidType, N extends boolean, const V extends LitInput<T> = LitInput<T>>(
  value: V,
  type: TypeSpec<T, N>,
): LitExpr<T, null extends V ? true : N>;

/**
 * A placeholder bound later with `frame.bind` or by a sealed query's caller.
 * Without a type it takes the type and domain of the column beside it (S25).
 *
 * `param.optional` creates a parameter that may be omitted (`required: false`).
 * Omitting it removes every criterion that mentions it from its `and`, `or`
 * or `not` (S26). It is never NULL, so the typed form keeps the nullability
 * of its type. Used where there is no criterion to remove, such as an
 * assigned expression, it is `E-PARAM` at plan compile.
 */
export interface ParamBuilder {
  <const Name extends string>(name: Name): Placeholder<Name, true>;
  <T extends ValidType, N extends boolean>(name: string, type: TypeSpec<T, N>): LitExpr<T, N>;
  optional<const Name extends string>(name: Name): Placeholder<Name, false>;
  optional<T extends ValidType, N extends boolean>(name: string, type: TypeSpec<T, N>): LitExpr<T, N>;
}

export declare const param: ParamBuilder;

/** "Now" minus `back`. Stays relative in permalinks and sealed queries (§11.3, decision 0203). */
export declare function ago(back: FixedDurationInput): LitExpr<TTime, false>;

/** "Now" minus `back` as a `Date32` calendar date in `tz` (default `"UTC"`). Stays relative in permalinks and sealed queries (§11.3, decisions 0069, 0184, 0203). */
export declare function agoDate(back: FixedDurationInput, options?: { readonly tz?: string }): LitExpr<TDate, false>;

/** The relative current instant ("now", zero offset). Stays relative in permalinks and sealed queries (§11.3, decisions 0107, 0203). */
export declare function now(): LitExpr<TTime, false>;

/** Omitted entry skipped by `all()` and `any()` (decision 0184). */
export type OmittedPred = undefined;

/** Variadic logical conjunction (`AND`) over row or aggregate predicates, skipping omitted entries; empty yields `lit(true, t.Bool)` (decision 0184). */
export declare function all(...preds: readonly OmittedPred[]): Expr<TBool, false>;
export declare function all<const P extends readonly (BoolValue | OmittedPred)[]>(...preds: P): Expr<TBool, AnyPartNull<P>>;
export declare function all<const P extends readonly (BoolAggOrConst | OmittedPred)[]>(...preds: P): Agg<TBool, AnyPartNull<P>>;

/** Variadic logical disjunction (`OR`) over row or aggregate predicates, skipping omitted entries; empty yields `lit(false, t.Bool)` (decision 0184). */
export declare function any(...preds: readonly OmittedPred[]): Expr<TBool, false>;
export declare function any<const P extends readonly (BoolValue | OmittedPred)[]>(...preds: P): Expr<TBool, AnyPartNull<P>>;
export declare function any<const P extends readonly (BoolAggOrConst | OmittedPred)[]>(...preds: P): Agg<TBool, AnyPartNull<P>>;

/** Bare scalar literal accepted by `concat()` and `concatWs()`. */
export type ConcatScalar = string | number | bigint | boolean | DateValue | InstantValue | DecimalValue;
/** Row or scalar operand accepted by `concat()` and `concatWs()` (non-string scalars auto-cast to `String`). */
export type ConcatRowPart = ConcatScalar | RequiredPlaceholder | Typed<"row" | "scalar", ScalarCastType, boolean> | null;
/** Aggregate or scalar operand accepted by `concat()` and `concatWs()` (non-string scalars auto-cast to `String`). */
export type ConcatAggPart = ConcatScalar | RequiredPlaceholder | AggOrConst<ScalarCastType, boolean> | null;

type ConcatNull<P extends readonly unknown[]> = P extends readonly [infer H, ...infer T]
  ? [H] extends [null]
    ? true
    : Or<H extends Typed<Kind, ValidType, infer HN> ? HN : false, ConcatNull<T>>
  : false;

/** Concatenates strings and auto-coerced scalar literals/expressions (`concat`); returns `NULL` if any part is `NULL` (decision 0184). */
export declare function concat<const Parts extends readonly [ConcatRowPart, ...ConcatRowPart[]]>(
  ...parts: Parts
): Expr<TStr, ConcatNull<Parts>>;
export declare function concat<const Parts extends readonly [ConcatAggPart, ...ConcatAggPart[]]>(
  ...parts: Parts
): Agg<TStr, ConcatNull<Parts>>;

/** Concatenates non-NULL parts separated by constant `sep` (`arrayStringConcat`), skipping `NULL` parts while keeping `""`; returns `""` when all parts are `NULL` (decision 0184). */
export declare function concatWs(
  sep: string | RequiredPlaceholder,
  ...parts: readonly [ConcatRowPart, ...ConcatRowPart[]]
): Expr<TStr, false>;
export declare function concatWs(
  sep: string | RequiredPlaceholder,
  ...parts: readonly [ConcatAggPart, ...ConcatAggPart[]]
): Agg<TStr, false>;

type WhenLitNull<O> = null extends O ? true : undefined extends O ? true : false;
type WhenValNull<V> =
  V extends null | undefined ? true
  : V extends Typed<Kind, ValidType, infer N> ? N
  : false;

type WidenIntPairs<P, HasS extends boolean> =
  [256, true] extends P ? TInt<256, true> :
  [256, false] extends P ? (HasS extends true ? never : TInt<256, false>) :
  [128, false] extends P ? (HasS extends true ? TInt<256, true> : TInt<128, false>) :
  [128, true] extends P ? TInt<128, true> :
  [64, false] extends P ? (HasS extends true ? TInt<128, true> : TInt<64, false>) :
  [64, true] extends P ? TInt<64, true> :
  [32, false] extends P ? (HasS extends true ? TInt<64, true> : TInt<32, false>) :
  [32, true] extends P ? TInt<32, true> :
  [16, false] extends P ? (HasS extends true ? TInt<32, true> : TInt<16, false>) :
  [16, true] extends P ? TInt<16, true> :
  [8, false] extends P ? (HasS extends true ? TInt<16, true> : TInt<8, false>) :
  TInt<8, true>;

type WidenIntUnion<U extends TInt> = WidenIntPairs<
  U extends TInt<infer W, infer S, number> ? [W, S] : never,
  true extends (U extends TInt<IntWidth, true, number> ? true : false) ? true : false
>;

type WidenNonAny<E extends ValidType> =
  [E] extends [never] ? TAny :
  [E] extends [TInt] ? WidenIntUnion<E> :
  E;

type WidenNumericUnion<U extends ValidType> =
  [U] extends [never] ? never :
  TFloat extends U ? TFloat :
  TDecimal extends U ? TDecimal :
  WidenNonAny<Exclude<U, TAny>>;

type WhenPeer<T extends ValidType> =
  T extends { readonly t: "tuple" }
    ? TTuple | TAny
    : FillNullPeer<T>;

type WhenExtractDType<V> = V extends Typed<Kind, infer U, boolean> ? U : never;
type WhenMerge<A extends ValidType, B extends ValidType> =
  [B] extends [never] ? A :
  [Exclude<B, A | TAny>] extends [never] ? A :
  [A] extends [TAny] ? WidenNumericUnion<B> :
  [A] extends [TFloat] ? TFloat :
  [A] extends [TDecimal] ? TDecimal :
  [A] extends [TInt] ? WidenNumericUnion<A | B> :
  [A] extends [{ readonly t: "tuple" }]
    ? [Exclude<B, TAny>] extends [{ readonly t: "tuple" }]
      ? UnionDType<A, Exclude<B, TAny>>
      : A
    : A;
type WhenMergeDType<A extends ValidType, B> = WhenMerge<A, WhenExtractDType<B>>;

type WhenLitScalar = string | boolean | bigint | number | Date | DateValue | InstantValue | DecimalValue;
type WhenArrLit =
  | readonly (string | null)[]
  | readonly (boolean | null)[]
  | readonly (bigint | null)[]
  | readonly (number | null)[]
  | readonly (Date | null)[]
  | readonly (DateValue | null)[]
  | readonly (InstantValue | null)[]
  | readonly (DecimalValue | null)[];
type WhenLitValue = WhenLitScalar | WhenArrLit;

type WhenArrElemPeer<E> =
  [E] extends [never] ? never :
  [E] extends [string] ? readonly (string | null)[] :
  [E] extends [boolean] ? readonly (boolean | null)[] :
  [E] extends [bigint] ? readonly (bigint | null)[] :
  [E] extends [number] ? readonly (number | null)[] :
  [E] extends [Date | InstantValue] ? readonly (Date | InstantValue | null)[] :
  [E] extends [DateValue] ? readonly (DateValue | null)[] :
  [E] extends [DecimalValue] ? readonly (DecimalValue | null)[] :
  never;
type WhenLitPeer<V extends WhenLitValue> =
  [V] extends [string] ? string :
  [V] extends [boolean] ? boolean :
  [V] extends [bigint] ? bigint :
  [V] extends [number] ? number :
  [V] extends [Date | InstantValue] ? Date | InstantValue :
  [V] extends [DateValue] ? DateValue :
  [V] extends [DecimalValue] ? DecimalValue :
  V extends readonly (infer E)[] ? WhenArrElemPeer<Exclude<E, null>> : never;

type ArrElemNull<V> = true extends (V extends readonly (infer E)[] ? (null extends E ? true : false) : false) ? true : false;
type WhenArrElemDType<E, N extends boolean> =
  [E] extends [never] ? never :
  [E] extends [string] ? TArray<TStr, N> :
  [E] extends [boolean] ? TArray<TBool, N> :
  [E] extends [bigint] ? TArray<TInt<64, true>, N> :
  [E] extends [number] ? TArray<TFloat, N> :
  [E] extends [Date | InstantValue] ? TArray<TTime, N> :
  [E] extends [DateValue] ? TArray<TDate, N> :
  [E] extends [DecimalValue] ? TArray<TDecimal, N> :
  never;
type WhenLitDType<V extends WhenLitValue, Extra = undefined> =
  [V] extends [string] ? TStr :
  [V] extends [boolean] ? TBool :
  [V] extends [bigint] ? TInt<64, true> :
  [V] extends [number] ? TFloat :
  [V] extends [Date | InstantValue] ? TTime :
  [V] extends [DateValue] ? TDate :
  [V] extends [DecimalValue] ? TDecimal :
  V extends readonly (infer E)[] ? WhenArrElemDType<Exclude<E, null>, ArrElemNull<V | Extra>> : never;

/** `if / else if / else` over row or aggregate expressions, bare JavaScript scalar/array literals, `null` branches, or untyped parameters, supporting both `when([[cond, val], ...], otherwise?)` and 3-arg `when(cond, thenVal, elseVal?)` (decisions 0118, 0182, 0184, 0203, 0224). */
export declare function when<
  V extends WhenLitValue,
  B2 extends WhenLitPeer<V> | RequiredPlaceholder | null = never,
  O extends WhenLitPeer<V> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly [
    readonly [condition: BoolValue, value: V],
    ...(readonly [condition: BoolValue, value: B2])[],
  ],
  otherwise?: O,
): Expr<WhenLitDType<V, B2 | O>, true extends WhenValNull<B2> | WhenLitNull<O> ? true : false>;
export declare function when<
  V extends WhenLitValue,
  B extends WhenLitPeer<V> | RequiredPlaceholder | null = never,
>(
  branches: readonly (readonly [condition: BoolValue, value: B])[],
  otherwise: V,
): Expr<WhenLitDType<V, B>, true extends WhenValNull<B> ? true : false>;
export declare function when<
  T extends ValidType,
  NO extends boolean,
  B extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null = never,
>(
  branches: readonly (readonly [condition: BoolValue, value: B])[],
  otherwise: Typed<"row" | "scalar", T, NO>,
): Expr<WhenMergeDType<T, B>, true extends WhenValNull<B> | NO ? true : false>;
export declare function when<
  T extends ValidType,
  N1 extends boolean,
  B2 extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null = never,
  O extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly [
    readonly [condition: BoolValue, value: Typed<"row" | "scalar", T, N1>],
    ...(readonly [condition: BoolValue, value: B2])[],
  ],
  otherwise?: O,
): Expr<WhenMergeDType<T, B2 | O>, true extends N1 | WhenValNull<B2> | WhenValNull<O> ? true : false>;
export declare function when<
  T extends ValidType,
  N extends boolean,
  B1 extends Lit<NoInfer<T>> | RequiredPlaceholder | null,
  B2 extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null = never,
  O extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly [
    readonly [condition: BoolValue, value: B1],
    readonly [condition: BoolValue, value: Typed<"row" | "scalar", T, N>],
    ...(readonly [condition: BoolValue, value: B2])[],
  ],
  otherwise?: O,
): Expr<WhenMergeDType<T, B2 | O>, true extends N | WhenValNull<B1> | WhenValNull<B2> | WhenValNull<O> ? true : false>;
export declare function when<
  T extends ValidType,
  N extends boolean,
  O extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly (readonly [condition: BoolValue, value: Typed<"row" | "scalar", T, N>])[],
  otherwise?: O,
): Expr<WhenMergeDType<T, O>, true extends N | WhenValNull<O> ? true : false>;
export declare function when<
  T extends ValidType,
  NO extends boolean,
  TV extends Lit<NoInfer<T>> | RequiredPlaceholder | null,
>(
  condition: BoolValue,
  thenValue: TV,
  elseValue: Typed<"row" | "scalar", T, NO>,
): Expr<T, true extends NO | WhenValNull<TV> ? true : false>;
export declare function when<
  V extends WhenLitValue,
  O extends WhenLitPeer<V> | RequiredPlaceholder | null | undefined = undefined,
>(
  condition: BoolValue,
  thenValue: V,
  elseValue?: O,
): Expr<WhenLitDType<V, O>, WhenLitNull<O>>;
export declare function when<
  V extends WhenLitValue,
  TV extends WhenLitPeer<V> | RequiredPlaceholder | null,
>(
  condition: BoolValue,
  thenValue: TV,
  elseValue: V,
): Expr<WhenLitDType<V, TV>, true extends WhenValNull<TV> ? true : false>;
export declare function when<
  T extends ValidType,
  N1 extends boolean,
  O extends Typed<"row" | "scalar", WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  condition: BoolValue,
  thenValue: Typed<"row" | "scalar", T, N1>,
  elseValue?: O,
): Expr<WhenMergeDType<T, O>, true extends N1 | WhenValNull<O> ? true : false>;
export declare function when<
  V extends WhenLitValue,
  B2 extends WhenLitPeer<V> | RequiredPlaceholder | null = never,
  O extends WhenLitPeer<V> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly [
    readonly [condition: BoolAggOrConst, value: V],
    ...(readonly [condition: BoolAggOrConst, value: B2])[],
  ],
  otherwise?: O,
): Agg<WhenLitDType<V, B2 | O>, true extends WhenValNull<B2> | WhenLitNull<O> ? true : false>;
export declare function when<
  V extends WhenLitValue,
  B extends WhenLitPeer<V> | RequiredPlaceholder | null = never,
>(
  branches: readonly (readonly [condition: BoolAggOrConst, value: B])[],
  otherwise: V,
): Agg<WhenLitDType<V, B>, true extends WhenValNull<B> ? true : false>;
export declare function when<
  T extends ValidType,
  NO extends boolean,
  B extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null = never,
>(
  branches: readonly (readonly [condition: BoolAggOrConst, value: B])[],
  otherwise: AggOrConst<T, NO>,
): Agg<WhenMergeDType<T, B>, true extends WhenValNull<B> | NO ? true : false>;
export declare function when<
  T extends ValidType,
  N1 extends boolean,
  B2 extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null = never,
  O extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly [
    readonly [condition: BoolAggOrConst, value: AggOrConst<T, N1>],
    ...(readonly [condition: BoolAggOrConst, value: B2])[],
  ],
  otherwise?: O,
): Agg<WhenMergeDType<T, B2 | O>, true extends N1 | WhenValNull<B2> | WhenValNull<O> ? true : false>;
export declare function when<
  T extends ValidType,
  N extends boolean,
  B1 extends Lit<NoInfer<T>> | RequiredPlaceholder | null,
  B2 extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null = never,
  O extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly [
    readonly [condition: BoolAggOrConst, value: B1],
    readonly [condition: BoolAggOrConst, value: AggOrConst<T, N>],
    ...(readonly [condition: BoolAggOrConst, value: B2])[],
  ],
  otherwise?: O,
): Agg<WhenMergeDType<T, B2 | O>, true extends N | WhenValNull<B1> | WhenValNull<B2> | WhenValNull<O> ? true : false>;
export declare function when<
  T extends ValidType,
  N extends boolean,
  O extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  branches: readonly (readonly [condition: BoolAggOrConst, value: AggOrConst<T, N>])[],
  otherwise?: O,
): Agg<WhenMergeDType<T, O>, true extends N | WhenValNull<O> ? true : false>;
export declare function when<
  T extends ValidType,
  NO extends boolean,
  TV extends Lit<NoInfer<T>> | RequiredPlaceholder | null,
>(
  condition: BoolAggOrConst,
  thenValue: TV,
  elseValue: AggOrConst<T, NO>,
): Agg<T, true extends NO | WhenValNull<TV> ? true : false>;
export declare function when<
  V extends WhenLitValue,
  O extends WhenLitPeer<V> | RequiredPlaceholder | null | undefined = undefined,
>(
  condition: BoolAggOrConst,
  thenValue: V,
  elseValue?: O,
): Agg<WhenLitDType<V, O>, WhenLitNull<O>>;
export declare function when<
  V extends WhenLitValue,
  TV extends WhenLitPeer<V> | RequiredPlaceholder | null,
>(
  condition: BoolAggOrConst,
  thenValue: TV,
  elseValue: V,
): Agg<WhenLitDType<V, TV>, true extends WhenValNull<TV> ? true : false>;
export declare function when<
  T extends ValidType,
  N1 extends boolean,
  O extends AggOrConst<WhenPeer<NoInfer<T>>, boolean> | Lit<NoInfer<T>> | RequiredPlaceholder | null | undefined = undefined,
>(
  condition: BoolAggOrConst,
  thenValue: AggOrConst<T, N1>,
  elseValue?: O,
): Agg<WhenMergeDType<T, O>, true extends N1 | WhenValNull<O> ? true : false>;

/** Value accepted as a dictionary lookup key or default expression (O-20, decision 0111). */
export type DictKeyInput = RowValue | number | bigint | string | boolean | Date | DateValue | InstantValue | DecimalValue | RequiredPlaceholder;

/** Options for `dictGet(dictionary, attribute, key, options)` (O-20, decision 0111). */
export type DictGetOptions =
  | {
      /** Return NULL when the key is absent (`dictGetOrNull`). Mutually exclusive with `default`. */
      readonly orNull?: true;
      readonly default?: never;
    }
  | {
      readonly orNull?: false;
      /** Fallback expression or literal when the key is absent (`dictGetOrDefault`). Mutually exclusive with `orNull`. */
      readonly default?: DictKeyInput | null;
    };

/** Value accepted as an aggregate-grain dictionary lookup key or default expression (decision 0209). */
type DictAggKeyInput = AggValue | number | bigint | string | boolean | Date | RequiredPlaceholder;

type DictAggGetOptions =
  | {
      readonly orNull?: true;
      readonly default?: never;
    }
  | {
      readonly orNull?: false;
      readonly default?: DictAggKeyInput | null;
    };

/**
 * Typed ClickHouse dictionary lookup (O-20, decision 0111). Safe in `loadPlan` safe mode (L11),
 * non-opaque to roles and causality, and validated offline against `CatalogSnapshot.dictionaries`
 * in Pass 1 (no `.as(type)` required). Supply an optional static type parameter (`dictGet<TStr>(...)`)
 * when static accessors such as `.str` are needed before compilation.
 */
export declare function dictGet(
  dictionary: string,
  attribute: string,
  key: DictKeyInput | readonly [DictKeyInput, ...DictKeyInput[]],
  options?: DictGetOptions,
): Expr<TOpaque, boolean>;
export declare function dictGet<T extends ValidType, N extends boolean = boolean>(
  dictionary: string,
  attribute: string,
  key: DictKeyInput | readonly [DictKeyInput, ...DictKeyInput[]],
  options?: DictGetOptions,
): Expr<T, N>;
export declare function dictGet(
  dictionary: string,
  attribute: string,
  key: DictAggKeyInput | readonly [DictAggKeyInput, ...DictAggKeyInput[]],
  options?: DictAggGetOptions,
): Agg<TOpaque, boolean>;
export declare function dictGet<T extends ValidType, N extends boolean = boolean>(
  dictionary: string,
  attribute: string,
  key: DictAggKeyInput | readonly [DictAggKeyInput, ...DictAggKeyInput[]],
  options?: DictAggGetOptions,
): Agg<T, N>;

/** Something a template may interpolate: an expression splices in, anything else binds as a parameter. */
export type Interpolation = RowValue | number | bigint | string | boolean | Date | DateValue | InstantValue | DecimalValue | null;

/** Plain key-value or options record accepted in formula interpolations (excluding typed expressions and placeholders). */
type FormulaRecordInterpolation = {
  readonly [kindTag]?: never;
  readonly [placeholderTag]?: never;
} & (
  | OverOptions
  | CumOptions
  | RollOptions
  | PartitionOrder
  | (PartitionOrder & { readonly default?: Interpolation | RequiredPlaceholder | null })
  | { readonly window: WindowSpec<"partition">; readonly default?: Interpolation | RequiredPlaceholder | null }
  | DictGetOptions
  | WindowFunnelOptions
  | { readonly type?: TypeSpec<ValidType, boolean> | string; readonly tz?: string; readonly format?: string }
  | { readonly loadFactor?: number }
  | { readonly [key: string]: Interpolation | RequiredPlaceholder }
);

/** Values a `where` formula may interpolate: row expressions, placeholders, value lists, type specs, sort keys, window specs, options/mapping records, single-column frames (for `in`), or bound literals. */
export type WhereInterpolation =
  | Interpolation
  | Placeholder<string, boolean>
  | TypeSpec<ValidType, boolean>
  | SortKeySpec<any>
  | WindowSpec
  | FormulaRecordInterpolation
  | readonly (string | number | bigint | boolean | Date | DateValue | InstantValue | DecimalValue)[]
  | AnyFrame
  | LocalFrame<any>;

/** Values an `expr` formula may interpolate: row expressions, reductions, placeholders, type specs, sort keys, window specs, options/mapping records, frames (for `in`/`subquery`), composite keys, or bound literals. */
export type FormulaInterpolation =
  | WhereInterpolation
  | AggValue
  | readonly Interpolation[];

declare const formulaTag: unique symbol;

/**
 * A parsed `expr` formula (§5.4, decisions 0081, 0187, 0222). Statically typed as `Expr<T, N>`
 * (defaulting to `TAny` unless `T` is given, so fluent operators chain cleanly while Pass 1
 * still type-checks strictly offline), exposes reduction combinators and window scopes
 * (`.where()`, `.distinct()`, `.over()`, `.cum()`, `.roll()`), is accepted in `.agg()` where
 * reductions inside the formula are verified at build time, and (when untyped) is accepted in
 * `filter()` predicates.
 */
export type FormulaExpr<T extends ValidType = TAny, N extends boolean = boolean> =
  Expr<T, N> & AggOps<T, N> & { readonly [formulaTag]: true };

/**
 * The formula surface (§5.4). Bare identifiers are column references by
 * name. Reductions (`sum`, `mean`, `count`, ...) are allowed inside `.agg()` or
 * with in-formula window scopes (`.over()`, `.cum()`, `.roll()`).
 * The result type defaults to `TAny` unless given:
 *   expr<TDecimal>`price * qty / ${100}`, expr<TFloat>`sum(price * qty) / sum(qty)`.
 */
export declare function expr(
  strings: TemplateStringsArray,
  ...values: readonly FormulaInterpolation[]
): FormulaExpr<TAny, boolean>;
export declare function expr<T extends ValidType, N extends boolean = boolean>(
  strings: TemplateStringsArray,
  ...values: readonly FormulaInterpolation[]
): FormulaExpr<T, N>;

/**
 * Predicate-typed formula (§5.4, decision 0081). Same grammar as `expr`,
 * statically typed as `Expr<TBool, boolean>` so it works directly in
 * `filter()`, `.where()`, and `when()` without `expr<TBool>` or a callback.
 */
export declare function where(
  strings: TemplateStringsArray,
  ...values: readonly WhereInterpolation[]
): Expr<TBool, boolean>;

/** Curated common ClickHouse scalar functions for editor autocomplete on `fn.*` (decision 0119). */
export type KnownScalarFn =
  | "abs" | "coalesce" | "ifNull" | "nullIf" | "multiIf" | "least" | "greatest" | "clamp"
  | "exp" | "log" | "ln" | "log2" | "log10" | "sqrt" | "cbrt" | "sin" | "cos" | "tan" | "erf" | "erfc" | "sigmoid"
  | "floor" | "ceil" | "trunc" | "roundBankers" | "isFinite" | "isInfinite"
  | "toDate" | "toDate32" | "toDateTime" | "toDateTime64" | "toStartOfInterval" | "toStartOfMinute"
  | "toStartOfHour" | "toStartOfDay" | "toStartOfWeek" | "toStartOfMonth" | "toStartOfQuarter" | "toStartOfYear"
  | "dateDiff" | "dateAdd" | "dateSub" | "formatDateTime" | "parseDateTimeBestEffort" | "toUnixTimestamp" | "toUnixTimestamp64Milli"
  | "lowerUTF8" | "upperUTF8" | "substringUTF8" | "trimBoth" | "trimLeft" | "trimRight" | "leftPadUTF8" | "rightPadUTF8"
  | "splitByChar" | "splitByString" | "arrayStringConcat" | "extract" | "extractAll" | "match" | "replaceOne" | "replaceAll" | "replaceRegexpOne" | "replaceRegexpAll"
  | "JSONExtractString" | "JSONExtractInt" | "JSONExtractFloat" | "JSONExtractBool" | "JSONExtractRaw" | "JSONHas" | "JSONLength"
  | "cityHash64" | "sipHash64" | "xxHash64" | "farmHash64" | "MD5" | "SHA256" | "hex" | "unhex" | "base64Encode" | "base64Decode"
  | "UUIDStringToNum" | "UUIDNumToString" | "generateUUIDv4" | "IPv4NumToString" | "IPv4StringToNum" | "IPv6NumToString" | "IPv6StringToNum"
  | "arrayJoin" | "arrayMap" | "arrayFilter" | "arrayDistinct" | "arraySort" | "arrayReverse" | "arrayFlatten" | "arrayReduce" | "has" | "hasAny" | "hasAll"
  | "mapKeys" | "mapValues" | "mapContains" | "tuple" | "tupleElement"
  | "bitAnd" | "bitOr" | "bitXor" | "bitNot" | "bitShiftLeft" | "bitShiftRight"
  | "greatCircleDistance" | "geoDistance" | "bar" | "formatReadableSize" | "formatReadableQuantity" | "version" | "currentDatabase";

/** Curated common ClickHouse aggregate functions for editor autocomplete on `aggFn.*` (decision 0119). */
export type KnownAggFn =
  | "count" | "countIf" | "sum" | "sumIf" | "avg" | "avgIf" | "avgWeighted" | "min" | "minIf" | "max" | "maxIf"
  | "argMin" | "argMax" | "any" | "anyLast" | "anyHeavy" | "topK" | "topKWeighted"
  | "groupArray" | "groupArrayIf" | "groupUniqArray" | "groupArraySample" | "groupArraySorted"
  | "uniq" | "uniqIf" | "uniqExact" | "uniqCombined" | "uniqHLL12" | "uniqTheta"
  | "quantile" | "quantiles" | "quantileExact" | "quantileExactWeighted" | "quantileTDigest" | "median"
  | "stddevPop" | "stddevSamp" | "varPop" | "varSamp" | "covarPop" | "covarSamp" | "corr"
  | "skewPop" | "skewSamp" | "kurtPop" | "kurtSamp" | "histogram" | "entropy"
  | "simpleLinearRegression" | "stochasticLinearRegression" | "retention" | "windowFunnel" | "sequenceMatch" | "sequenceCount"
  | "deltaSum" | "deltaSumTimestamp" | "exponentialMovingAverage" | "exponentialTimeDecayedAvg";

export type ScalarFnCall = (...args: readonly Interpolation[]) => Expr<TOpaque, boolean>;
export type AggFnCall = ((...args: readonly Interpolation[]) => Agg<TOpaque, true>) & {
  /** Bind constant aggregate parameters for parametric ClickHouse aggregates, e.g. `aggFn.topK.with(5)(r.sym)` (decision 0136). */
  readonly with: (...params: readonly Interpolation[]) => (...args: readonly Interpolation[]) => Agg<TOpaque, true>;
};

/** Any scalar function the server lists (§5.5). Curated ClickHouse functions autocomplete; any server name is accepted. Result is opaque until `.as(type)`. */
export type FnNamespace = Readonly<Record<KnownScalarFn, ScalarFnCall>> & {
  readonly [name: string]: ScalarFnCall;
};
export declare const fn: FnNamespace;

/** Any aggregate function the server lists. Curated ClickHouse aggregates autocomplete; any server name is accepted. Result is an opaque reduction. */
export type AggFnNamespace = Readonly<Record<KnownAggFn, AggFnCall>> & {
  readonly [name: string]: AggFnCall;
};
export declare const aggFn: AggFnNamespace;

/** A raw SQL fragment (§5.5). Opaque; refused in safe mode and by `seal` unless allow-listed. */
export type RawFragment = Expr<TOpaque, boolean> & { readonly raw: true };
export declare function sql(strings: TemplateStringsArray, ...values: readonly Interpolation[]): RawFragment;

/** Numeric coordinate / scalar operand accepted by `geo.*` builders (canonical `(lon, lat)` order; decision 0258). */
export type GeoNumArg<N extends boolean = boolean> =
  | number
  | Placeholder<string>
  | Typed<"row", TFloat | TInt | TDecimal | TAny, N>;

/** Integer operand accepted by `geo.*` builders (H3 resolution, k-ring distance, tile z/x/y, geohash precision). */
export type GeoIntArg<N extends boolean = boolean> =
  | number
  | bigint
  | Placeholder<string>
  | Typed<"row", TInt | TAny, N>;

/** String operand accepted by `geo.*` builders (WKT, WKB, geohash, hex H3 string). */
export type GeoStrArg<N extends boolean = boolean> =
  | string
  | Placeholder<string>
  | Typed<"row", TStr<string, string> | TAny, N>;

/** H3 cell index operand (`TH3Index`, `bigint` literal, or parameter). */
export type GeoH3Arg<N extends boolean = boolean> =
  | bigint
  | Placeholder<string>
  | Typed<"row", TH3Index | TAny, N>;

/** ClickHouse `h3PolygonToCellsWithContainment` containment mode. */
export type H3ContainmentMode = "center" | "full" | "overlap" | "overlap_bbox";

/**
 * Closed, L9/safe-mode compliant geospatial & Uber H3 expression builders (decision 0258, #782).
 * Every coordinate helper takes canonical `(lon, lat)` order and lowers safely across ClickHouse
 * server versions (including `geotoh3_argument_order` and `h3togeo_lon_lat_result_order`).
 */
export interface GeoBuilders {
  /** Construct a ClickHouse `Point` (`(lon, lat)::Point`). */
  point(lon: GeoNumArg, lat: GeoNumArg): Expr<TGeo<"Point">, false>;
  /** Extract longitude (`Float64`, element 1) from a `Point`. */
  lon(point: GeoPoint | Typed<"row", TGeo<"Point"> | TAny, boolean>): Expr<TFloat, false>;
  /** Extract latitude (`Float64`, element 2) from a `Point`. */
  lat(point: GeoPoint | Typed<"row", TGeo<"Point"> | TAny, boolean>): Expr<TFloat, false>;
  /** Index `(lon, lat)` at H3 resolution `res` (`0..15`), returning branded `TH3Index` (version-safe across `geotoh3_argument_order`). */
  toH3(lon: GeoNumArg, lat: GeoNumArg, res: GeoIntArg): Expr<TH3Index, false>;
  /** True when `cell` is a valid H3 index (`h3IsValid(cell) = 1`). */
  h3IsValid(cell: GeoH3Arg): Expr<TBool, false>;
  /** H3 resolution (`0..15`, `UInt8`) of `cell` (`h3GetResolution`). */
  h3Res(cell: GeoH3Arg): Expr<TInt<8, false>, false>;
  /** Ancestor H3 cell at coarser resolution `res` (`h3ToParent`). */
  h3Parent(cell: GeoH3Arg, res: GeoIntArg): Expr<TH3Index, false>;
  /** Descendant H3 cells at finer resolution `res` (`h3ToChildren`). */
  h3Children(cell: GeoH3Arg, res: GeoIntArg): Expr<TArray<TH3Index, false>, false>;
  /** H3 k-ring neighborhood within grid distance `k` (`h3kRing`). */
  h3KRing(cell: GeoH3Arg, k: GeoIntArg): Expr<TArray<TH3Index, false>, false>;
  /** Grid distance (`Int64`, negative if invalid/unreachable) between two H3 cells (`h3Distance`). */
  h3Distance(a: GeoH3Arg, b: GeoH3Arg): Expr<TInt<64, true>, false>;
  /** Exact geodesic cell area in square meters (`h3CellAreaM2`). */
  h3AreaM2(cell: GeoH3Arg): Expr<TFloat, false>;
  /** Cell centroid as canonical `(lon, lat)` `Point` (version-safe across `h3togeo_lon_lat_result_order`). */
  h3ToGeo(cell: GeoH3Arg): Expr<TGeo<"Point">, false>;
  /** Cell boundary polygon as canonical `(lon, lat)` `Ring` (`flipCoordinates(h3ToGeoBoundary(cell)::Ring)`). */
  h3ToBoundary(cell: GeoH3Arg): Expr<TGeo<"Ring">, false>;
  /** True when `cell` is one of the 12 H3 pentagons at its resolution (`h3IsPentagon(cell) = 1`). */
  h3IsPentagon(cell: GeoH3Arg): Expr<TBool, false>;
  /** Sequence of H3 cells forming a grid line from `a` to `b` (`h3Line`). */
  h3Line(a: GeoH3Arg, b: GeoH3Arg): Expr<TArray<TH3Index, false>, false>;
  /** H3 great-circle distance in meters between `(lon1, lat1)` and `(lon2, lat2)` (swaps to ClickHouse `h3PointDistM(lat, lon)`). */
  h3PointDistM(lon1: GeoNumArg, lat1: GeoNumArg, lon2: GeoNumArg, lat2: GeoNumArg): Expr<TFloat, false>;
  /** Format `TH3Index` as canonical lowercase 15-hex-character string (`h3ToString`). */
  h3ToString(cell: GeoH3Arg): Expr<TStr, false>;
  /** Parse a hex H3 string into branded `TH3Index` (`stringToH3`). */
  stringToH3(hex: GeoStrArg): Expr<TH3Index, false>;
  /** Cover a `Ring`, `Polygon`, or `MultiPolygon` with H3 cells at resolution `res` (`h3PolygonToCellsWithContainment`, avoiding `26.10` `h3PolygonToCells` regression). */
  h3PolygonToCells(
    polygon: Typed<"row", TGeo<"Ring" | "Polygon" | "MultiPolygon"> | TAny, boolean>,
    res: GeoIntArg,
    mode?: H3ContainmentMode,
  ): Expr<TArray<TH3Index, false>, false>;
  /** Encode `(lon, lat)` as a geohash string of `precision` (default 12; `geohashEncode`). */
  geohashEncode(lon: GeoNumArg, lat: GeoNumArg, precision?: GeoIntArg): Expr<TStr, false>;
  /** Decode a geohash string to a canonical `(lon, lat)` `Point` (`geohashDecode(hash)::Point`). */
  geohashDecode(hash: GeoStrArg): Expr<TGeo<"Point">, false>;
  /** Enumerate geohashes of `precision` covering `[lonMin, latMin, lonMax, latMax]` (`geohashesInBox`). */
  geohashesInBox(
    lonMin: GeoNumArg,
    latMin: GeoNumArg,
    lonMax: GeoNumArg,
    latMax: GeoNumArg,
    precision: GeoIntArg,
  ): Expr<TArray<TStr, false>, false>;
  /** WGS 84 ellipsoidal distance in meters between `(lon1, lat1)` and `(lon2, lat2)` (`geoDistance`). */
  distanceM(lon1: GeoNumArg, lat1: GeoNumArg, lon2: GeoNumArg, lat2: GeoNumArg): Expr<TFloat, false>;
  /** ClickHouse `greatCircleDistance` in meters between `(lon1, lat1)` and `(lon2, lat2)`. */
  greatCircleM(lon1: GeoNumArg, lat1: GeoNumArg, lon2: GeoNumArg, lat2: GeoNumArg): Expr<TFloat, false>;
  /** ClickHouse `greatCircleAngle` in degrees between `(lon1, lat1)` and `(lon2, lat2)`. */
  greatCircleAngle(lon1: GeoNumArg, lat1: GeoNumArg, lon2: GeoNumArg, lat2: GeoNumArg): Expr<TFloat, false>;
  /** Exact spherical WGS 84 authalic haversine distance in meters between `(lon1, lat1)` and `(lon2, lat2)` (avoids `greatCircleDistance`'s ~0.24% tangent-plane approximation). */
  haversineM(lon1: GeoNumArg, lat1: GeoNumArg, lon2: GeoNumArg, lat2: GeoNumArg): Expr<TFloat, false>;
  /** True when `point` lies inside `polygon` (`pointInPolygon(point, polygon) = 1`). */
  pointInPolygon(
    point: GeoPoint | Typed<"row", TGeo<"Point"> | TAny, boolean>,
    polygon: Typed<"row", TGeo<"Ring" | "Polygon" | "MultiPolygon"> | TAny, boolean>,
  ): Expr<TBool, false>;
  /** Planar Cartesian area of a `Polygon` or `MultiPolygon` (`polygonAreaCartesian`). */
  polygonAreaCartesian(polygon: Typed<"row", TGeo<"Ring" | "Polygon" | "MultiPolygon"> | TAny, boolean>): Expr<TFloat, false>;
  /** Planar Cartesian intersection of two polygons (`polygonsIntersectionCartesian`). */
  polygonsIntersectionCartesian(
    a: Typed<"row", TGeo<"Polygon" | "MultiPolygon"> | TAny, boolean>,
    b: Typed<"row", TGeo<"Polygon" | "MultiPolygon"> | TAny, boolean>,
  ): Expr<TGeo<"MultiPolygon">, false>;
  /** Planar Cartesian union of two polygons (`polygonsUnionCartesian`). */
  polygonsUnionCartesian(
    a: Typed<"row", TGeo<"Polygon" | "MultiPolygon"> | TAny, boolean>,
    b: Typed<"row", TGeo<"Polygon" | "MultiPolygon"> | TAny, boolean>,
  ): Expr<TGeo<"MultiPolygon">, false>;
  /** Encode a geometry as raw ISO WKB bytes in `String` (read losslessly via `Column.getBytes()`). */
  wkb(geom: Typed<"row", TGeo | TAny, boolean>): Expr<TStr, false>;
  /** Encode a geometry as WKT text (`wkt`). */
  wkt(geom: Typed<"row", TGeo | TAny, boolean>): Expr<TStr, false>;
  /** Parse WKT string into ClickHouse `Point` (`readWKTPoint`). */
  readWktPoint(text: GeoStrArg): Expr<TGeo<"Point">, false>;
  /** Parse WKT string into ClickHouse `Ring` (`readWKTRing`). */
  readWktRing(text: GeoStrArg): Expr<TGeo<"Ring">, false>;
  /** Parse WKT string into ClickHouse `LineString` (`readWKTLineString`). */
  readWktLineString(text: GeoStrArg): Expr<TGeo<"LineString">, false>;
  /** Parse WKT string into ClickHouse `Polygon` (`readWKTPolygon`). */
  readWktPolygon(text: GeoStrArg): Expr<TGeo<"Polygon">, false>;
  /** Parse WKT string into ClickHouse `MultiPolygon` (`readWKTMultiPolygon`). */
  readWktMultiPolygon(text: GeoStrArg): Expr<TGeo<"MultiPolygon">, false>;
  /** Parse WKB binary `String` into ClickHouse `Point` (`readWKBPoint`). */
  readWkbPoint(bytes: GeoStrArg): Expr<TGeo<"Point">, false>;
  /** Parse WKB binary `String` into ClickHouse `Ring` (`readWKBRing`). */
  readWkbRing(bytes: GeoStrArg): Expr<TGeo<"Ring">, false>;
  /** Parse WKB binary `String` into ClickHouse `LineString` (`readWKBLineString`). */
  readWkbLineString(bytes: GeoStrArg): Expr<TGeo<"LineString">, false>;
  /** Parse WKB binary `String` into ClickHouse `Polygon` (`readWKBPolygon`). */
  readWkbPolygon(bytes: GeoStrArg): Expr<TGeo<"Polygon">, false>;
  /** Parse WKB binary `String` into ClickHouse `MultiPolygon` (`readWKBMultiPolygon`). */
  readWkbMultiPolygon(bytes: GeoStrArg): Expr<TGeo<"MultiPolygon">, false>;
  /** Slippy-map Web Mercator tile bounding box `Polygon` for `(z, x, y)` (`MVTBoundingBox`). */
  mvtBbox(z: GeoIntArg, x: GeoIntArg, y: GeoIntArg): Expr<TGeo<"Polygon">, false>;
  /** Clip and project a geometry into MVT tile coordinates (`MVTEncodeGeom(geom, z, x, y[, extent[, buffer[, clip]]])`). */
  mvtEncodeGeom(
    geom: Typed<"row", TGeo | TAny, boolean>,
    z: GeoIntArg,
    x: GeoIntArg,
    y: GeoIntArg,
    extent?: GeoIntArg,
    buffer?: GeoIntArg,
    clip?: boolean | Typed<"row", TBool | TAny, boolean>,
  ): Expr<TGeo<"Geometry">, false>;
}

/** Closed L9-safe geospatial & Uber H3 expression builders (canonical `(lon, lat)` order; decision 0258). */
export declare const geo: GeoBuilders;

// ============================================================================
// 7. Frame: verbs, terminals, sources
// ============================================================================

/** The column namespace of a frame: `frame.c`, and the argument of every callback. */
export type RowOf<S extends Schema> = {
  readonly [K in keyof S]: Expr<S[K]["dtype"], S[K]["nullable"]>;
};

/**
 * A record of named expressions. JavaScript enumerates integer-like keys
 * first, so a new column named "2024" lands before its siblings. Follow with
 * `select(...names)` where the order matters.
 */
export type ExprRecord = { readonly [name: string]: RowValue };
export type FormulaValue = Typed<"row", ValidType, boolean> & { readonly [formulaTag]: true };
export type AggRecord = { readonly [name: string]: AggValue | FormulaValue };

export type SchemaOf<R extends { readonly [name: string]: Typed }> = {
  readonly [K in keyof R]: R[K] extends Typed<Kind, infer T, infer N> ? ColType<T, N> : never;
};

type IsDynamic<S extends Schema> =
  0 extends 1 & S
    ? false
    : string extends keyof S
      ? [S[string]["dtype"]] extends [TAny]
        ? [TAny] extends [S[string]["dtype"]]
          ? true
          : false
        : false
      : false;

type KeepDynamic<S extends Schema, Out extends Schema> =
  IsDynamic<S> extends true ? DynamicSchema : Out;

export type Assigned<S extends Schema, R extends ExprRecord> =
  IsDynamic<S> extends true ? DynamicSchema : Simplify<Omit<S, keyof R> & SchemaOf<R>>;

type DynamicPick<S extends Schema, K extends keyof S> =
  IsDynamic<S> extends true ? DynamicSchema : Simplify<Pick<S, K>>;

type DynamicOmit<S extends Schema, K extends keyof S> =
  IsDynamic<S> extends true ? DynamicSchema : Simplify<Omit<S, K>>;

type SelectNames<S extends Schema, K extends keyof S & string> =
  IsDynamic<S> extends true ? readonly K[] : readonly [K, ...K[]];

export type Renamed<S extends Schema, M extends { readonly [K in keyof S]?: string }> = {
  readonly [K in keyof S as K extends keyof M ? (M[K] extends string ? M[K] : K) : K]: S[K];
};

/** `S` with every float column made nullable. */
export type NanToNull<S extends Schema> = {
  readonly [K in keyof S]: S[K]["dtype"] extends TFloat ? ColType<TFloat, true> : S[K];
};

type ExtractDimValues<Dims, K extends string> =
  [Dims] extends [undefined]
    ? never
    : Dims extends readonly (infer Entry)[]
      ? Entry extends readonly [K, { readonly values: readonly (infer V extends string)[] }]
        ? [V] extends [never]
          ? never
          : string extends V
            ? never
            : V
        : never
      : K extends keyof Dims
        ? Dims[K] extends { readonly values: readonly (infer V extends string)[] }
          ? [V] extends [never]
            ? never
            : string extends V
              ? never
              : V
          : never
        : never;

type CheckRoleMap<M, Col extends string> =
  M extends readonly unknown[]
    ? unknown
    : [Exclude<keyof M & string, Col>] extends [never]
      ? unknown
      : { readonly [K in Exclude<keyof M & string, Col>]: never };

type CheckScopedRoleKeys<R, Col extends string> =
  ("measures" extends keyof R ? { readonly measures?: CheckRoleMap<NonNullable<R["measures"]>, Col> } : unknown) &
  ("dimensions" extends keyof R ? { readonly dimensions?: CheckRoleMap<NonNullable<R["dimensions"]>, Col> } : unknown) &
  ("identifiers" extends keyof R ? { readonly identifiers?: CheckRoleMap<NonNullable<R["identifiers"]>, Col> } : unknown);

/**
 * Reflects inline declared dimension values and `concordance: true` bridge
 * mode from `withRoles(...)` into `TStr<Hint, Brand>` statically (§4.3, §8.1).
 */
export type WithRoleHints<
  S extends Schema,
  R extends ScopedRoles<keyof S & string>,
> = IsDynamic<S> extends true
  ? DynamicSchema
  : Simplify<{
      readonly [K in keyof S]: K extends string
        ? S[K] extends ColType<TStr<infer H, infer B>, infer N>
          ? [ExtractDimValues<R["dimensions"], K>] extends [never]
            ? (R["concordance"] extends true ? ("" extends B ? ColType<TStr<H, "*">, N> : S[K]) : S[K])
            : ColType<TStr<ExtractDimValues<R["dimensions"], K>, R["concordance"] extends true ? ("" extends B ? "*" : B) : B>, N>
          : S[K]
        : S[K];
    }>;

/**
 * Record-shorthand filter criteria (§5.2, decisions 0080, 0209): each entry expands to
 * `eq` (literal or placeholder) or `isIn` (array), ANDed. For `Array(...)` columns, a
 * single array literal expands to `eq` and a non-empty list of arrays expands to `isIn`.
 * Entries set to `undefined` are skipped. Excludes `Typed` and `Placeholder` via brand tags.
 */
type FilterAtom<T extends ValidType> = Lit<T> | ConstTyped<Peer<T>, false>;

export type FilterRecord<S extends Schema> = {
  readonly [kindTag]?: never;
  readonly [placeholderTag]?: never;
} & {
  readonly [K in keyof S]?:
    | FilterAtom<S[K]["dtype"]>
    | readonly FilterAtom<S[K]["dtype"]>[]
    | Placeholder<string>;
};

export type PredicateValue = BoolValue | FormulaExpr<TAny, boolean>;

export type Predicate<S extends Schema> =
  | PredicateValue
  | readonly PredicateValue[]
  | FilterRecord<S>
  | ((r: RowOf<S>) => PredicateValue | readonly PredicateValue[]);

/** One entry of record-shorthand `select({ alias: "col" | expr | ((r) => expr) })` (§5.2, decisions 0080, 0188). */
export type SelectEntry<S extends Schema> = (keyof S & string) | RowValue | ((r: RowOf<S>) => RowValue);

/** Record-shorthand projection/rename: `{ alias: "col", computed: expr | ((r) => expr) }` (§5.2, decisions 0080, 0188). */
export type SelectRecord<S extends Schema> = {
  readonly [kindTag]?: never;
  readonly [placeholderTag]?: never;
} & {
  readonly [name: string]: SelectEntry<S>;
};

/** Output schema of record-shorthand `select(spec)`. */
export type SelectSchema<S extends Schema, R extends SelectRecord<S>> = {
  readonly [K in keyof R]: R[K] extends keyof S & string
    ? S[R[K]]
    : R[K] extends (...args: never[]) => infer Out
      ? Out extends Typed<Kind, infer T, infer N> ? ColType<T, N> : never
      : R[K] extends Typed<Kind, infer T, infer N>
        ? ColType<T, N>
        : never;
};

/** One argument in mixed `select("a", { b: ... }, "c")` (decision 0188). */
export type SelectItem<S extends Schema> = (keyof S & string) | SelectRecord<S>;

type SelectItemSchema<S extends Schema, Item> =
  Item extends keyof S & string
    ? Pick<S, Item>
    : Item extends SelectRecord<S>
      ? SelectSchema<S, Item>
      : {};

type MergeSelectItems<S extends Schema, Items extends readonly unknown[]> =
  Items extends readonly [infer Head, ...infer Tail]
    ? SelectItemSchema<S, Head> & MergeSelectItems<S, Tail>
    : {};

/** Per-column NULL replacement map for `Frame.fillNull(spec)` (decision 0188). */
export type FillNullSpec<S extends Schema> = {
  readonly [kindTag]?: never;
  readonly [placeholderTag]?: never;
} & {
  readonly [K in keyof S]?: Lit<S[K]["dtype"]> | Typed<"row" | "scalar", S[K]["dtype"], boolean> | FormulaValue;
};

type FillNullCol<C extends ColType, V> =
  V extends undefined
    ? C
    : V extends Typed<Kind, ValidType, infer VN>
      ? ColType<C["dtype"], VN>
      : ColType<C["dtype"], false>;

/** Output schema of `fillNull(spec)`: narrows columns filled with non-null fallbacks to `nullable: false`. */
export type FillNullSchema<S extends Schema, R> =
  IsDynamic<S> extends true
    ? DynamicSchema
    : Simplify<{
        readonly [K in keyof S]: K extends keyof R ? FillNullCol<S[K], R[K]> : S[K];
      }>;

/** Output schema of `dropNull(...cols)`: narrows dropped-null columns to `nullable: false`. */
export type DropNull<S extends Schema, K extends keyof S = keyof S> =
  IsDynamic<S> extends true
    ? DynamicSchema
    : Simplify<{
        readonly [P in keyof S]: P extends K ? ColType<S[P]["dtype"], false> : S[P];
      }>;

/** Per-column type conversion map for `Frame.cast(spec)` (decision 0188). */
export type CastSpec<S extends Schema> = {
  readonly [kindTag]?: never;
  readonly [placeholderTag]?: never;
} & {
  readonly [K in keyof S]?: TypeSpec<ValidType, boolean>;
};

/** Output schema of `cast(spec)`: updates cast columns' dtypes and widens nullability per `CoreOps.cast`. */
export type CastSchema<S extends Schema, R> =
  IsDynamic<S> extends true
    ? DynamicSchema
    : Simplify<{
        readonly [K in keyof S]: K extends keyof R
          ? R[K] extends TypeSpec<infer U, infer UN>
            ? ColType<U, Or<S[K]["nullable"], UN>>
            : S[K]
          : S[K];
      }>;

/** Output schema of `assignEach(cols, fn)` replacing each column in `K` with `fn`'s return type. */
export type AssignEachSchema<S extends Schema, K extends keyof S, Out extends RowValue> =
  IsDynamic<S> extends true
    ? DynamicSchema
    : Simplify<{
        readonly [P in keyof S]: P extends K ? ColType<Out[typeof dtypeTag], Out[typeof nullTag]> : S[P];
      }>;

/** Options for `groupBy(..., options)`. */
export interface GroupByOptions {
  readonly dropNull?: boolean;
}

/** One computed group-key value: a row expression or a row callback `(r) => expr` (decision 0188). */
export type GroupKeyValue<S extends Schema> = RowValue | ((r: RowOf<S>) => RowValue);

/** Record of computed group keys `{ name: expr | ((r) => expr) }` (decision 0188). */
export type GroupKeyRecord<S extends Schema> = {
  readonly [kindTag]?: never;
  readonly [placeholderTag]?: never;
  readonly dropNull?: GroupKeyValue<S>;
} & {
  readonly [name: string]: GroupKeyValue<S>;
};

/** Output schema of a computed group-key record. */
export type GroupKeyRecordSchema<S extends Schema, R> = {
  readonly [K in keyof R]: R[K] extends (...args: never[]) => infer Out
    ? Out extends Typed<Kind, infer T, infer N> ? ColType<T, N> : never
    : R[K] extends Typed<Kind, infer T, infer N>
      ? ColType<T, N>
      : never;
};

/** One argument in variadic/mixed `groupBy("a", { day: (r) => ... })` (decision 0188). */
export type GroupKeyItem<S extends Schema> = (keyof S & string) | GroupKeyRecord<S>;

type GroupItemSchema<S extends Schema, Item> =
  Item extends keyof S & string
    ? Pick<S, Item>
    : Item extends Record<string, unknown>
      ? GroupKeyRecordSchema<S, Item>
      : {};

type MergeGroupItems<S extends Schema, Items extends readonly unknown[]> =
  Items extends readonly [infer Head, ...infer Tail]
    ? GroupItemSchema<S, Head> & MergeGroupItems<S, Tail>
    : {};

/** Options for `countBy(...keys, options?)` (decision 0188). */
export interface CountByOptions<As extends string = "count"> {
  /** Output count column name (default `"count"`). */
  readonly as?: As;
  /** Sort descending by count with ascending key tie-breakers (default `true`). */
  readonly sort?: boolean;
  /** Exclude rows where any group key is NULL (default `false`). */
  readonly dropNull?: boolean;
}

/** Sort order specification for `topN(n, orderBy, options?)` (decision 0188). */
export type TopNOrder<S extends Schema> =
  | SortItem<S>
  | readonly SortItem<S>[]
  | ((r: RowOf<S>) => SortItem<S> | readonly SortItem<S>[]);

/** Options for `topN(n, orderBy, options?)` (decision 0188). */
export interface TopNOptions<K extends string = string> {
  /** Partition key(s): keep top `n` rows per group instead of globally. */
  readonly by?: K | readonly K[];
  /** Retain rows tied at rank `<= n` via `qualify(rank({ orderBy }).over(...).le(n))` (default `false`). */
  readonly ties?: boolean;
}

/** Options for `dedup(keys, options?)`: inline ordering applied before `LIMIT 1 BY` (decision 0218). */
export interface DedupOptions<S extends Schema> {
  /** Primary sort order applied before `LIMIT 1 BY` (keeps the first row per key in this order). */
  readonly orderBy?: TopNOrder<S>;
  /** Secondary tie-breaking sort key(s) appended after `orderBy` (requires `orderBy`). */
  readonly tieBreak?: TopNOrder<S>;
}

type PivotValue<S extends Schema, On extends keyof S & string> =
  S[On]["dtype"] extends TEnum<infer L> ? L :
  S[On]["dtype"] extends TStr<infer H, string> ? H | (string & {}) :
  S[On]["dtype"] extends TInt ? number | bigint :
  S[On]["dtype"] extends TFloat ? number :
  S[On]["dtype"] extends TBool ? boolean :
  Lit<S[On]["dtype"]>;

type PivotColName<V> = V extends string | number | bigint | boolean ? `${V}` : string;

type PivotKeys<S extends Schema, On extends keyof S & string, Vals> =
  Vals extends readonly (infer V)[]
    ? PivotColName<V>
    : S[On]["dtype"] extends TEnum<infer L>
      ? L
      : never;

type PivotTotalName<Total> =
  Total extends string ? Total :
  Total extends true ? "total" :
  never;

type PivotAggCol<A> = A extends Typed<Kind, infer T, infer N> ? ColType<T, N> : ColType<TAny, boolean>;

/** Options for `pivot({ by?, on, values?, agg?, total? })` (decision 0188). */
export interface PivotOptions<
  S extends Schema,
  On extends keyof S & string,
  By extends keyof S & string = never,
  Vals extends readonly PivotValue<S, On>[] | undefined = undefined,
  A extends AggValue | FormulaValue = Agg<TInt<64, false>, false>,
  Total extends string | boolean | undefined = undefined,
> {
  /** Optional grouping key column(s). Omit to pivot the whole frame into a single row. */
  readonly by?: By | readonly By[];
  /** Column whose distinct values become pivoted output columns. */
  readonly on: On;
  /** Explicit pivot values; optional when `on` is a closed `Enum` (auto-inferred from its labels). */
  readonly values?: Vals;
  /** Aggregate expression per pivoted column (defaults to `count()`). */
  readonly agg?: ((r: RowOf<S>) => A) | A;
  /** Optional grand-total column aggregating across all rows (`true` uses `"total"`, or a custom column name). */
  readonly total?: Total;
}

type CheckPivotValues<S extends Schema, On extends keyof S & string, Vals> =
  Vals extends readonly unknown[]
    ? unknown
    : S[On]["dtype"] extends TEnum<string> | TAny
      ? unknown
      : { readonly values: readonly PivotValue<S, On>[] };

/** Output schema of `pivot({ by?, on, values?, agg?, total? })`. */
export type PivotSchema<
  S extends Schema,
  By extends keyof S,
  On extends keyof S & string,
  Vals,
  A,
  Total,
> = IsDynamic<S> extends true
  ? DynamicSchema
  : AsSchema<
      Simplify<
        Pick<S, By> &
        { readonly [P in PivotKeys<S, On, Vals>]: PivotAggCol<A> } &
        { readonly [P in PivotTotalName<Total>]: PivotAggCol<A> }
      >
    >;

export type SortItem<S extends Schema> =
  | (keyof S & string)
  | RowValue
  | SortKeySpec<(keyof S & string) | RowValue>;

export type SortSpec<S extends Schema> =
  | SortItem<S>
  | ((r: RowOf<S>) => SortItem<S> | readonly SortItem<S>[]);

/** Columns of `S` that hold a date or a time. */
export type TemporalKey<S extends Schema> = {
  [K in keyof S & string]: S[K]["dtype"] extends TDate | TTime | TAny ? K : never;
}[keyof S & string];

/** Columns of `S` that hold a numeric value (`TInt`, `TFloat`, `TDecimal` or `TAny`). */
export type NumericKey<S extends Schema> = {
  [K in keyof S & string]: S[K]["dtype"] extends NumLike ? K : never;
}[keyof S & string];

export type JoinHow = "inner" | "left" | "full" | "semi" | "anti";

/** Mapped join keys: `{ leftKey: "rightKey" }`. Left key names stay; right keys merge and drop (S9, decision 0080). */
export type JoinOnMap<L extends Schema, R extends Schema> = {
  readonly [K in keyof L & string]?: keyof R & string;
};

/** Single join key entry: one same-named key or a `{ leftKey: "rightKey" }` map (decision 0189). */
export type JoinOnItem<L extends Schema, R extends Schema> =
  | (keyof L & keyof R & string)
  | JoinOnMap<L, R>;

/** Join key specification: one key, a list of keys, a `{ leftKey: "rightKey" }` map, or a mixed list `["sym", { venue: "exchange" }]` (§5.2, decision 0189). */
export type JoinOn<L extends Schema, R extends Schema> =
  | JoinOnItem<L, R>
  | readonly JoinOnItem<L, R>[];

/** Inline right-side column picker for joins: one column name, a list of column names, or an `{ alias: "rightCol" }` map (decision 0189). */
export type JoinSelect<R extends Schema> =
  | (keyof R & string)
  | readonly (keyof R & string)[]
  | { readonly [Alias: string]: (keyof R & string) | undefined };

type PairBrandOk<A extends ValidType, B extends ValidType> =
  A extends TStr<string, infer BA>
    ? B extends TStr<string, infer BB>
      ? ("*" extends BA ? true : "*" extends BB ? true : [BA] extends [BB] ? ([BB] extends [BA] ? true : false) : false)
      : true
    : true;

type MismatchedJoinItem<L extends Schema, R extends Schema, Item> =
  Item extends string
    ? (Item extends keyof L & keyof R ? (PairBrandOk<L[Item]["dtype"], R[Item]["dtype"]> extends true ? never : Item) : never)
    : Item extends Record<string, unknown>
      ? { [K in keyof Item & keyof L & string]: Exclude<Item[K], undefined> extends keyof R ? (PairBrandOk<L[K]["dtype"], R[Exclude<Item[K], undefined>]["dtype"]> extends true ? never : K) : never }[keyof Item & keyof L & string]
      : never;

type MismatchedJoinKey<L extends Schema, R extends Schema, On> =
  On extends string
    ? (On extends keyof L & keyof R ? (PairBrandOk<L[On]["dtype"], R[On]["dtype"]> extends true ? never : On) : never)
    : On extends readonly (infer Item)[] ? MismatchedJoinItem<L, R, Item> : MismatchedJoinItem<L, R, On>;

type CheckJoinBrands<L extends Schema, R extends Schema, On> =
  string extends keyof L
    ? unknown
    : string extends keyof R
      ? unknown
      : [MismatchedJoinKey<L, R, NoInfer<On>>] extends [never]
        ? unknown
        : { readonly [dtypeTag]: `Identifier brand mismatch on join key: ${MismatchedJoinKey<L, R, NoInfer<On>> & string}` };

type LeftKeysItem<Item> =
  Item extends string ? Item :
  Item extends Record<string, unknown> ? { [K in keyof Item & string]: Exclude<Item[K], undefined> extends never ? never : K }[keyof Item & string] :
  never;

type LeftKeys<On> =
  On extends string ? On : On extends readonly (infer Item)[] ? LeftKeysItem<Item> : LeftKeysItem<On>;

type RightKeysItem<Item> =
  Item extends string ? Item :
  Item extends Record<string, infer RK> ? Exclude<RK, undefined> & string :
  never;

type RightKeys<On> =
  On extends string ? On : On extends readonly (infer Item)[] ? RightKeysItem<Item> : RightKeysItem<On>;

type RightKeyInItem<Item, K extends string> =
  Item extends string ? (K extends Item ? K : never) :
  Item extends Record<string, unknown> ? (K extends keyof Item ? Exclude<Item[K], undefined> & string : never) :
  never;

type RightKeyOf<On, K extends string> =
  (On extends readonly (infer Item)[] ? RightKeyInItem<Item, K> : RightKeyInItem<On, K>) extends infer R
    ? [R] extends [never] ? K : R & string
    : K;

type NextSignedBits<B extends IntWidth> = B extends 8 ? 16 : B extends 16 ? 32 : B extends 32 ? 64 : B extends 64 ? 128 : 256;
type MaxIntBits<A extends IntWidth, B extends IntWidth> =
  A extends B ? A : A extends 256 ? 256 : B extends 256 ? 256 : A extends 128 ? 128 : B extends 128 ? 128
  : A extends 64 ? 64 : B extends 64 ? 64 : A extends 32 ? 32 : B extends 32 ? 32 : A extends 16 ? 16 : B extends 16 ? 16 : 8;
type FullInt<A extends TInt, B extends TInt> =
  A extends TInt<infer AB, infer AS>
    ? B extends TInt<infer BB, infer BS>
      ? AS extends BS
        ? TInt<MaxIntBits<AB, BB>, AS>
        : AS extends true
          ? AB extends MaxIntBits<AB, BB>
            ? AB extends BB ? TInt<NextSignedBits<BB>, true> : TInt<AB, true>
            : TInt<NextSignedBits<BB>, true>
          : BB extends MaxIntBits<AB, BB>
            ? BB extends AB ? TInt<NextSignedBits<AB>, true> : TInt<BB, true>
            : TInt<NextSignedBits<AB>, true>
      : TInt
    : TInt;

type FullKeyDType<A extends ValidType, B extends ValidType> =
  [A] extends [TAny] ? TAny :
  [B] extends [TAny] ? TAny :
  A extends TInt ? (B extends TInt ? FullInt<A, B> : B extends TFloat ? TFloat : B extends TDecimal ? TDecimal : A) :
  A extends TFloat ? (B extends TInt ? TFloat : A) :
  A extends TDecimal ? (B extends TInt ? TDecimal : A) :
  A extends TEnum ? (B extends TStr<string, string> ? TStr : A) :
  A extends TStr<string, string> ? (B extends TEnum ? TStr : A) :
  A;

/** Options shared by filtering joins (`semiJoin`, `antiJoin`) and full joins. */
export interface FilterJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
> {
  /** Same-named key column(s), `{ leftKey: "rightKey" }` map, or mixed list. Left key names are kept in the output (S9). */
  readonly on: On;
  /** Extra conditions beyond key equality. */
  readonly where?: (left: RowOf<L>, right: RowOf<R>) => BoolValue | readonly BoolValue[];
  /** Makes NULL keys match each other, as pandas does (S6). */
  readonly nullsEqual?: boolean;
  /** Default "m:m", with `A-FANOUT` when the right side has no uniqueness evidence (S7). */
  readonly expect?: JoinCardinality;
  /** Runs a duplicate count first. Costs one extra query. */
  readonly validate?: boolean;
}

/** Options for `fullJoin` (decision 0189). */
export interface FullJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> extends FilterJoinOptions<L, R, On> {
  /** Appended to right-side names that collide. Default "_right". What still collides is `E-DUPCOL` (S9). */
  readonly suffix?: RS;
  /** Pick or alias right-side columns inline without wrapping `right.select(...)` (join keys preserved transparently, decision 0189). */
  readonly select?: Sel;
}

/** Options for `leftJoin` (and base for `JoinOptions`). */
export interface LeftJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> extends FullJoinOptions<L, R, On, RS, Sel> {
  /**
   * Where both sides have `knownAt`, an inner or a left join writes the later of the two into the left side's column, and keeps the
   * role (§8.1): NULL where either is NULL, and the left side's own where the row met nothing. Without it the role is dropped and
   * reported.
   */
  readonly knownAt?: "later";
  /**
   * Where both sides have `recordedAt`, an inner or a left join writes the later of the two into the left side's column, and keeps the
   * role (§8.1, decision 0159): NULL where either is NULL, and the left side's own where the row met nothing. Without it the role is
   * dropped and reported.
   */
  readonly recordedAt?: "later";
}

export interface JoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
  How extends JoinHow = "inner",
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> extends LeftJoinOptions<L, R, On, RS, Sel> {
  readonly how?: How;
}

/** Options for `crossJoin` (Cartesian product with optional `where`, `suffix`, and inline right-column `select`, decision 0189). */
export interface CrossJoinOptions<
  L extends Schema,
  R extends Schema,
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> {
  /** Filter predicate evaluated over left and right rows. */
  readonly where?: (left: RowOf<L>, right: RowOf<R>) => BoolValue | readonly BoolValue[];
  /** Appended to right-side names that collide. Default "_right". What still collides is `E-DUPCOL` (S9). */
  readonly suffix?: RS;
  /** Pick or alias right-side columns inline without wrapping `right.select(...)` (decision 0189). */
  readonly select?: Sel;
}

export type MatchStatus = TEnum<"valid" | "invalid" | "unmatched">;

/** One right-side column name or explicit sort-key spec (`asc("col")`, `desc("col")`, `{ by, dir, nulls, collate }`) for `asofJoin.tieBreak` (decision 0182). */
export type AsofTieBreakKey<R extends Schema> = (keyof R & string) | SortKeySpec<keyof R & string>;

export interface AsofOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R> = never,
  How extends "left" | "inner" = "left",
  RS extends string = "_right",
  Status extends string = never,
  Sel extends JoinSelect<R> | undefined = undefined,
> {
  readonly on?: On;
  /** The one inequality: left time against right time (S20). Accepts `[leftCol, rightCol]`, a shared column name `"ts"`, or omitted to default from left/right `eventTime` roles (`E-ROLE` if unset, decision 0218). Both columns stay in the output, so age and audit remain possible. */
  readonly time?: (TemporalKey<L> & TemporalKey<R>) | readonly [left: TemporalKey<L>, right: TemporalKey<R>];
  readonly how?: How;
  /** "forward" looks ahead and is reported by `checkCausal`. */
  readonly direction?: "backward" | "forward";
  /** Whether a right row at exactly the left time may match. Default true. */
  readonly allowExact?: boolean;
  /** Applied after the latest right row is chosen, and pushed into the right scan. */
  readonly tolerance?: FixedDurationInput;
  /** Orders right rows sharing keys and time. Defaults from right frame's `tieBreakSeq` or matching `uniqueOrder`/`uniqueKeys` role; pass `"unique"` to assert uniqueness (decision 0189). */
  readonly tieBreak?: AsofTieBreakKey<R> | readonly AsofTieBreakKey<R>[] | "unique";
  /** Adds a status column. A matched row that fails `valid` keeps its right-side values for audit. */
  readonly validateMatch?: {
    readonly valid: (right: RowOf<R>) => BoolValue;
    readonly as: Status;
  };
  /** Optional system-recording clock guard (`right[rRec] <= left[lRec]` or fixed/parameterized `cutoff`, decision 0159). */
  readonly recordedAt?:
    | readonly [left: TemporalKey<L>, right: TemporalKey<R>]
    | { readonly left: TemporalKey<L>; readonly right: TemporalKey<R>; readonly allowExact?: boolean }
    | { readonly right: TemporalKey<R>; readonly cutoff: Lit<TTime | TDate> | RequiredPlaceholder | Expr<TTime | TDate, false>; readonly allowExact?: boolean };
  readonly suffix?: RS;
  /** Pick or alias right-side columns inline without wrapping `right.select(...)` (keys/time/tieBreak preserved transparently, decision 0189). */
  readonly select?: Sel;
}

type OuterCol<C extends ColType> = C["dtype"] extends { readonly t: "array" | "map" | "tuple" | "json" | "any" }
  ? C
  : ColType<C["dtype"], true>;

export interface UnionByNameOptions<AllowMissing extends boolean = true> {
  /** Fill columns absent from a branch with typed `NULL` (or empty default for non-scalar composites). Default `true`. */
  readonly allowMissing?: AllowMissing;
}

type SameTupleKeys<A, B> =
  [keyof A] extends [never] ? false :
  string extends keyof A ? false :
  string extends keyof B ? false :
  [keyof A] extends [keyof B]
    ? [keyof B] extends [keyof A] ? true : false
    : false;

type UnionLeafCol<A extends ColType, B extends ColType> =
  A extends ColType<infer AD, infer AN>
    ? B extends ColType<infer BD, infer BN>
      ? AD extends TAny ? ColType<TAny, boolean> :
        BD extends TAny ? ColType<TAny, boolean> :
        ColType<FullKeyDType<AD, BD>, AD extends { readonly t: "array" | "map" } ? false : Or<AN, BN>>
      : ColType<TAny, boolean>
    : ColType<TAny, boolean>;

type UnionNestedTupleItems<A extends readonly ColType[], B extends readonly ColType[]> =
  readonly ColType[] extends A ? readonly ColType[] :
  readonly ColType[] extends B ? readonly ColType[] :
  A extends readonly [infer AH extends ColType, ...infer AT extends readonly ColType[]]
    ? B extends readonly [infer BH extends ColType, ...infer BT extends readonly ColType[]]
      ? readonly [UnionLeafCol<AH, BH>, ...UnionNestedTupleItems<AT, BT>]
      : readonly ColType[]
    : B extends readonly [] ? readonly [] : readonly ColType[];

type UnionNestedTupleFields<AF, BF> =
  [NonNullable<AF>] extends [Readonly<Record<string, ColType>>]
    ? [NonNullable<BF>] extends [Readonly<Record<string, ColType>>]
      ? SameTupleKeys<NonNullable<AF>, NonNullable<BF>> extends true
        ? { readonly [K in keyof NonNullable<AF> & keyof NonNullable<BF> & string]: UnionLeafCol<NonNullable<AF>[K], NonNullable<BF>[K]> }
        : Readonly<Record<never, never>>
      : Readonly<Record<never, never>>
    : Readonly<Record<never, never>>;

type UnionElemDType<A extends ValidType, B extends ValidType> =
  A extends { readonly t: "array"; readonly item: infer AE extends ValidType; readonly itemNullable: infer AN extends boolean }
    ? B extends { readonly t: "array"; readonly item: infer BE extends ValidType; readonly itemNullable: infer BN extends boolean }
      ? TArray<FullKeyDType<AE, BE>, Or<AN, BN>>
      : B extends TAny ? TAny : A
    : A extends { readonly t: "map"; readonly key: infer AK extends ValidType; readonly value: infer AV extends ValidType; readonly valueNullable: infer AVN extends boolean }
      ? B extends { readonly t: "map"; readonly key: infer BK extends ValidType; readonly value: infer BV extends ValidType; readonly valueNullable: infer BVN extends boolean }
        ? TMap<FullKeyDType<AK, BK>, FullKeyDType<AV, BV>, Or<AVN, BVN>>
        : B extends TAny ? TAny : A
      : A extends { readonly t: "tuple"; readonly items: infer AI extends readonly ColType[]; readonly fields?: infer AF }
        ? B extends { readonly t: "tuple"; readonly items: infer BI extends readonly ColType[]; readonly fields?: infer BF }
          ? TTuple<UnionNestedTupleItems<AI, BI>, UnionNestedTupleFields<AF, BF>>
          : B extends TAny ? TAny : A
        : FullKeyDType<A, B>;

type UnionElemCol<A extends ColType, B extends ColType> =
  A extends ColType<infer AD, infer AN>
    ? B extends ColType<infer BD, infer BN>
      ? AD extends TAny ? ColType<TAny, boolean> :
        BD extends TAny ? ColType<TAny, boolean> :
        ColType<UnionElemDType<AD, BD>, AD extends { readonly t: "array" | "map" } ? false : Or<AN, BN>>
      : ColType<TAny, boolean>
    : ColType<TAny, boolean>;

type UnionTupleItems<A extends readonly ColType[], B extends readonly ColType[]> =
  readonly ColType[] extends A ? readonly ColType[] :
  readonly ColType[] extends B ? readonly ColType[] :
  A extends readonly [infer AH extends ColType, ...infer AT extends readonly ColType[]]
    ? B extends readonly [infer BH extends ColType, ...infer BT extends readonly ColType[]]
      ? readonly [UnionElemCol<AH, BH>, ...UnionTupleItems<AT, BT>]
      : readonly ColType[]
    : B extends readonly [] ? readonly [] : readonly ColType[];

type UnionTupleFields<AF, BF> =
  [NonNullable<AF>] extends [Readonly<Record<string, ColType>>]
    ? [NonNullable<BF>] extends [Readonly<Record<string, ColType>>]
      ? SameTupleKeys<NonNullable<AF>, NonNullable<BF>> extends true
        ? { readonly [K in keyof NonNullable<AF> & keyof NonNullable<BF> & string]: UnionElemCol<NonNullable<AF>[K], NonNullable<BF>[K]> }
        : Readonly<Record<never, never>>
      : Readonly<Record<never, never>>
    : Readonly<Record<never, never>>;

type UnionDType<A extends ValidType, B extends ValidType> =
  A extends { readonly t: "array"; readonly item: infer AE extends ValidType; readonly itemNullable: infer AN extends boolean }
    ? B extends { readonly t: "array"; readonly item: infer BE extends ValidType; readonly itemNullable: infer BN extends boolean }
      ? TArray<FullKeyDType<AE, BE>, Or<AN, BN>>
      : B extends TAny ? TAny : A
    : A extends { readonly t: "map"; readonly key: infer AK extends ValidType; readonly value: infer AV extends ValidType; readonly valueNullable: infer AVN extends boolean }
      ? B extends { readonly t: "map"; readonly key: infer BK extends ValidType; readonly value: infer BV extends ValidType; readonly valueNullable: infer BVN extends boolean }
        ? TMap<FullKeyDType<AK, BK>, FullKeyDType<AV, BV>, Or<AVN, BVN>>
        : B extends TAny ? TAny : A
      : A extends { readonly t: "tuple"; readonly items: infer AI extends readonly ColType[]; readonly fields?: infer AF }
        ? B extends { readonly t: "tuple"; readonly items: infer BI extends readonly ColType[]; readonly fields?: infer BF }
          ? TTuple<UnionTupleItems<AI, BI>, UnionTupleFields<AF, BF>>
          : B extends TAny ? TAny : A
        : FullKeyDType<A, B>;

type UnionCol<A extends ColType, B extends ColType> =
  A["dtype"] extends TAny
    ? ColType<TAny, boolean>
    : B["dtype"] extends TAny
      ? ColType<TAny, boolean>
      : ColType<
          UnionDType<A["dtype"], B["dtype"]>,
          A["dtype"] extends { readonly t: "array" | "map" } ? false : Or<A["nullable"], B["nullable"]>
        >;

type SimplifySchema<T> = { readonly [K in keyof T]: T[K] } & {};

export type UnionByName<A extends Schema, B extends Schema, AllowMissing extends boolean = true> = SimplifySchema<
  {
    readonly [K in keyof A & string]: K extends keyof B
      ? UnionCol<A[K], B[K]>
      : AllowMissing extends true ? OuterCol<A[K]> : A[K];
  } & {
    readonly [K in Exclude<keyof B & string, keyof A>]:
      AllowMissing extends true ? OuterCol<B[K]> : B[K];
  }
>;

type UnionByNameMany<S extends Schema, Others extends readonly Frame<any>[], AllowMissing extends boolean = true> =
  Others extends readonly [Frame<infer Head>, ...infer Tail extends readonly Frame<any>[]]
    ? UnionByNameMany<UnionByName<S, Head extends Schema ? Head : Schema, AllowMissing>, Tail, AllowMissing>
    : S;

type LocalUnionByNameMany<S extends Schema, Others extends readonly (LocalFrame<any> | Table<any>)[], AllowMissing extends boolean = true> =
  Others extends readonly [LocalFrame<infer Head> | Table<infer Head>, ...infer Tail extends readonly (LocalFrame<any> | Table<any>)[]]
    ? LocalUnionByNameMany<UnionByName<S, Head extends Schema ? Head : Schema, AllowMissing>, Tail, AllowMissing>
    : S;

type JoinRightSide<L extends Schema, R extends Schema, On, How extends JoinHow, RS extends string, Sel> =
  [Sel] extends [undefined]
    ? {
        readonly [K in Exclude<keyof R & string, RightKeys<On>> as K extends keyof L ? `${K}${RS}` : K]:
          How extends "left" | "full" ? OuterCol<R[K]> : R[K];
      }
    : Sel extends keyof R & string
      ? {
          readonly [K in Sel as K extends keyof L ? `${K}${RS}` : K]:
            How extends "left" | "full" ? OuterCol<R[K]> : R[K];
        }
      : Sel extends readonly (infer K extends keyof R & string)[]
        ? {
            readonly [P in K as P extends keyof L ? `${P}${RS}` : P]:
              How extends "left" | "full" ? OuterCol<R[P]> : R[P];
          }
        : Sel extends Record<string, (keyof R & string) | undefined>
          ? {
              readonly [Alias in keyof Sel & string as Exclude<Sel[Alias], undefined> extends never
                ? never
                : Alias extends keyof L ? `${Alias}${RS}` : Alias]:
                How extends "left" | "full" ? OuterCol<R[Exclude<Sel[Alias], undefined>]> : R[Exclude<Sel[Alias], undefined>];
            }
          : unknown;

type JoinRightOrDyn<L extends Schema, R extends Schema, On, How extends JoinHow, RS extends string, Sel> =
  IsDynamic<L> extends true
    ? {}
    : IsDynamic<R> extends true
      ? DynamicSchema
      : JoinRightSide<L, R, On, How, RS, Sel>;

export type Joined<
  L extends Schema,
  R extends Schema,
  On,
  How extends JoinHow,
  RS extends string,
  Sel = undefined,
> = How extends "semi" | "anti"
  ? L
  : How extends "full"
    ? SimplifySchema<
        {
          readonly [K in keyof L & string]: L[K]["dtype"] extends TAny
            ? L[K]
            : K extends LeftKeys<On>
              ? RightKeyOf<On, K> extends keyof R
                ? ColType<FullKeyDType<L[K]["dtype"], R[RightKeyOf<On, K>]["dtype"]>, Or<L[K]["nullable"], R[RightKeyOf<On, K>]["nullable"]>>
                : L[K]
              : OuterCol<L[K]>;
        } & JoinRightOrDyn<L, R, On, "full", RS, Sel>
      >
    : SimplifySchema<L & JoinRightOrDyn<L, R, On, How, RS, Sel>>;

type AsofJoined<
  L extends Schema,
  R extends Schema,
  On,
  How extends "left" | "inner",
  RS extends string,
  Status extends string,
  Sel = undefined,
> = SimplifySchema<
  Joined<L, R, On, How, RS, Sel> &
    (IsDynamic<L> extends true ? {} : { readonly [P in Status]: ColType<MatchStatus, false> })
>;

export type ResampleFill =
  | "none"
  | "locf"
  | "zero"
  | "linear"
  | { readonly policy: "locf" | "zero" | "linear"; readonly stalenessCap?: FixedDurationInput };

export interface ResampleOptions<
  S extends Schema,
  On extends TemporalKey<S> = TemporalKey<S>,
  K extends keyof S & string = never,
  Fill extends ResampleFill = ResampleFill,
> {
  /** Date or timestamp column to bucket; defaults to the frame's declared `eventTime` role (decision 0188). */
  readonly on?: On;
  readonly by?: K | readonly K[];
  readonly tz?: string;
  /** Default "left" at every grain (S16). */
  readonly label?: "left" | "right";
  readonly fill?: Fill;
}

type GroupedKeys<S extends Schema, Keys extends Schema | keyof S> =
  [Keys] extends [keyof S] ? Pick<S, Keys & keyof S> : Keys extends Schema ? Keys : never;

type NullableKeys<S extends Schema> = {
  readonly [K in keyof S]: OuterCol<S[K]>;
};

type WithTotalsSchema<S extends Schema, GK extends string> = {
  readonly [K in keyof S]: K extends GK ? OuterCol<S[K]> : S[K];
};

export interface Grouped<S extends Schema, Keys extends Schema | keyof S = keyof S> {
  agg<R extends AggRecord, const Totals extends boolean = false>(
    build: ((r: RowOf<S>) => R) | R,
    options?: { readonly totals?: Totals },
  ): Frame<
    KeepDynamic<S, Simplify<(Totals extends true ? NullableKeys<GroupedKeys<S, Keys>> : GroupedKeys<S, Keys>) & SchemaOf<R>>>,
    IsDynamic<S> extends true ? any : keyof GroupedKeys<S, Keys> & string
  >;
  /** Sugar for `.agg({ [as]: count() })` (default `as = "count"`, decision 0188). */
  count<const As extends string = "count">(
    as?: As,
  ): Frame<
    KeepDynamic<S, Simplify<GroupedKeys<S, Keys> & { readonly [P in As]: ColType<TInt<64, false>, false> }>>,
    IsDynamic<S> extends true ? any : keyof GroupedKeys<S, Keys> & string
  >;
  /** Append a ratio-safe grand-total row with NULL scalar group keys when aggregating (decision 0188). */
  withTotals(): Grouped<S, AsSchema<NullableKeys<GroupedKeys<S, Keys>>>>;
  /** Emit hierarchical prefix subtotals and grand total via ClickHouse `GROUP BY ... WITH ROLLUP` (subtotal keys are `Nullable`, decision 0193). */
  withRollup(): Grouped<S, AsSchema<NullableKeys<GroupedKeys<S, Keys>>>>;
  /** Emit all 2^k grouping-set combinations via ClickHouse `GROUP BY ... WITH CUBE` (subtotal keys are `Nullable`, decision 0193). */
  withCube(): Grouped<S, AsSchema<NullableKeys<GroupedKeys<S, Keys>>>>;
}

/** Unified column type across unpivoted columns using `UnionCol` (decision 0193). */
type UnpivotValueCol<S extends Schema, Cols extends readonly (keyof S & string)[]> =
  string extends Cols[number]
    ? ColType<TAny, boolean>
    : Cols extends readonly [infer Head extends keyof S & string, ...infer Tail extends readonly (keyof S & string)[]]
      ? Tail extends readonly []
        ? S[Head]
        : UnionCol<S[Head], UnpivotValueCol<S, Tail>>
      : ColType<TAny, boolean>;

/** Options for `Frame.unpivot()` / `LocalFrame.unpivot()` (decision 0193). */
export interface UnpivotOptions<
  S extends Schema,
  Cols extends readonly (keyof S & string)[] = readonly (keyof S & string)[],
  NameAs extends string = "name",
  ValueAs extends string = "value",
> {
  /** Non-empty list of columns to melt from wide to long format. */
  readonly columns: Cols;
  /** Output column name holding the original column name (`String`, non-nullable). Defaults to `"name"`. */
  readonly nameAs?: NameAs;
  /** Output column name holding the unified column value. Defaults to `"value"`. */
  readonly valueAs?: ValueAs;
}

/** Output schema of `Frame.unpivot()` / `LocalFrame.unpivot()` (decision 0193). */
export type UnpivotSchema<
  S extends Schema,
  Cols extends readonly (keyof S & string)[],
  NameAs extends string = "name",
  ValueAs extends string = "value",
> = KeepDynamic<
  S,
  Simplify<
    Omit<S, Cols[number] | NameAs | ValueAs> & {
      readonly [P in NameAs]: ColType<TStr, false>;
    } & {
      readonly [P in ValueAs]: UnpivotValueCol<S, Cols>;
    }
  >
>;

/** Options for `Frame.sample()` / `LocalFrame.sample()` (decision 0193). */
export interface SampleOptions {
  /** Optional deterministic offset (`[0, 1)` for fractional rates; `[0, 1)` or non-negative integer for row counts). */
  readonly offset?: number;
}

type FilledSchema<R extends AggRecord, Fill extends ResampleFill> = {
  readonly [K in keyof R]: R[K] extends Typed<"agg", infer T, infer N>
    ? ColType<
        Fill extends "linear" | { readonly policy: "linear" } ? TFloat : T,
        Fill extends { readonly stalenessCap: FixedDurationInput } ? true : N
      >
    : never;
};

export interface Resampled<S extends Schema, On extends keyof S, Keys extends keyof S, Fill extends ResampleFill = "none"> {
  /** One row per bucket and key. The bucket column keeps the name of `on` and is never NULL. */
  agg<R extends AggRecord>(
    build: ((r: RowOf<S>) => R) | R,
  ): Frame<KeepDynamic<S, Simplify<Pick<S, Keys> & { readonly [P in On]: ColType<TTime, false> } & FilledSchema<R, Fill>>>>;
}

export interface ExplodeOptions<As extends string = string, Outer extends boolean = false> {
  /** Output column name for the exploded element. Defaults to replacing `column` in place. */
  readonly as?: As;
  /** Retain rows whose array is empty (NULL for scalar elements, independent of `join_use_nulls`, L9). Default false. */
  readonly outer?: Outer;
}

type ExplodeElem<C extends ColType, Outer extends boolean> =
  C["dtype"] extends TArray<infer E, infer EN>
    ? ColType<E, Outer extends true ? (E extends TArray | AnyMap | TTuple | TJson | TOpaque ? EN : true) : EN>
    : C["dtype"] extends TAny
      ? ColType<TAny, boolean>
      : never;

export type Exploded<S extends Schema, K extends keyof S & string, As extends string, Outer extends boolean> =
  IsDynamic<S> extends true
    ? DynamicSchema
    : Simplify<Omit<S, As> & { readonly [P in As]: ExplodeElem<S[K], Outer> }>;

/**
 * When to run a pre-flight `EXPLAIN ESTIMATE` round-trip (§11.1).
 *   "auto"      skip pre-flight when server `max_rows_to_read` + `throw`
 *               can be enforced per query; run pre-flight on locked profiles
 *   "preflight" always run `EXPLAIN ESTIMATE` before uncached scans
 *   "server"    rely on server profile/query settings only; never pre-flight
 */
export type GuardMode = "auto" | "preflight" | "server";

export interface QueryBudget {
  readonly maxScanRows?: number;
  /** Rows a bounded discovery read may touch (§4.5). Default 10 million **[HYP M3]**. */
  readonly discoveryRows?: number;
  /** Tables that automatic observation may read, in catalog order (§4.5). Default 20 **[HYP M3]**. */
  readonly discoveryTables?: number;
  readonly maxScanBytes?: number;
  readonly maxSeconds?: number;
  readonly maxResultRows?: number;
  readonly maxResultBytes?: number;
  /** Controls pre-flight `EXPLAIN ESTIMATE` latency on interactive queries (§11.1). Default "auto". */
  readonly guardMode?: GuardMode;
  /** What to do when a source has no estimate (§11.1). */
  readonly onUnknown?: "allow" | "confirm" | "deny";
}

export interface ExecOptions {
  readonly signal?: AbortSignal;
  /** A named latest-wins slot: a newer query in the slot cancels this one. */
  readonly slot?: string;
  readonly budget?: QueryBudget;
  readonly skipEstimate?: boolean;
  /** Also runs the unrewritten query and compares the results. For tests and `doctor` (§10). */
  readonly verify?: "differential";
  readonly onProgress?: (progress: QueryProgress) => void;
  /** Per-query maximum time to wait for HTTP response headers on each attempt (§9.4, decision 0134). */
  readonly headerTimeout?: FixedDurationInput;
  /** Per-query maximum total wall-clock time across retries and body transfer (§9.4, decision 0134). */
  readonly timeout?: FixedDurationInput;
  /** Per-query attribution text appended to ClickHouse `log_comment` alongside `chdf:<planHash>` when changeable (§9.2, decision 0134). */
  readonly logComment?: string;
  /** Per-query HTTP headers merged over connection headers (§9.2, decision 0134). Cannot override auth or content-type headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Per-query ClickHouse settings merged over connection settings and gated by probed `changeable` permissions (§9.2, L9, decision 0134). */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** Caller-supplied ClickHouse `query_id` (`[A-Za-z0-9._-]{1,120}`; retries append `-r<n>`; decision 0146). */
  readonly queryId?: string;
  /** Validated lowercase W3C Trace Context `traceparent` header (`00-<32hex>-<16hex>-<2hex>`) forwarded to ClickHouse (§9.2, decision 0146). */
  readonly traceparent?: string;
  /** Per-query cache override: `"bypass"`/`false` skips lookup & write; `"refresh"` skips lookup and updates cache. */
  readonly cache?: "default" | "bypass" | "refresh" | false;
  /** Per-query retry override (`false` disables retries; `RetryOptions` overrides retry bounds/predicate). */
  readonly retry?: boolean | RetryOptions;
  /** Optional parameter bindings applied for this execution without mutating the frame (S26, decision 0186). */
  readonly params?: { readonly [param: string]: BindValue };
}

/** Options accepted by `Frame.sql()` for offline SQL compilation (L10, decision 0186). */
export interface SqlOptions {
  readonly codec?: Codec;
  readonly now?: string;
  readonly rewrites?: boolean;
  /** Optional parameter bindings applied for this compilation without mutating the frame (L10, S26, decision 0186). */
  readonly params?: { readonly [param: string]: BindValue };
}

export interface Estimate {
  /** Rows, marks and parts to be read from MergeTree tables. Says nothing about joins, sorts or memory. */
  readonly rows: bigint;
  readonly marks: bigint;
  readonly parts: number;
  /** Sources that produced no estimate. */
  readonly unknown: readonly string[];
}

// ---- Discovery (§4.4, §4.5) --------------------------------------------------

export type FieldRole = "entityKey" | "eventTime" | "tieBreakSeq" | "knownAt" | "recordedAt" | "dimension" | "measure";

/** One column of a frame, as `info()` reports it. Derived from the plan and the catalog; no request. */
export interface Field {
  readonly name: string;
  /** Absent when the type is not known offline (§6.2). */
  readonly typeText?: string;
  readonly dtype?: ChDtype;
  readonly nullable?: boolean;
  readonly roles: readonly FieldRole[];
  /** Closed and declared parts, plus anything observed that the connection has loaded. */
  readonly domain: Domain;
  readonly comment?: string;
  /** Present when the column passes through from a catalog column unchanged. */
  readonly origin?: ColumnOrigin;
  /** Key flags of the origin column. */
  readonly keys?: KeyFlags;
  /** Active nominal identifier numbering scheme when an `identifiers` role applies to this column (§8.1, decision 0176). */
  readonly identifierScheme?: string;
}

/** One inferred role currently in effect on a frame, with the catalog rule that produced it (§8.5, decisions/0092, 0176). */
export interface InferredFact {
  readonly fact: "eventTime" | "entityKeys" | "measure" | "dimension" | "identifier" | "recordedAt" | "tieBreakSeq";
  readonly columns: readonly string[];
  readonly source: string;
}

/** Source table summary attached to `frame.info()` when resolved from catalog metadata (§4.4, decision 0176). */
export interface FrameSourceInfo extends TableName {
  readonly engine: string;
  readonly isView?: boolean;
  readonly viewKind?: ViewKind;
  readonly viewMeta?: ViewMeta;
  readonly rmvSourceView?: RmvSourceInfo;
  readonly projections?: readonly ProjectionInfo[];
  readonly skipIndexes?: readonly SkipIndexInfo[];
}

export interface FrameInfo {
  readonly fields: readonly Field[];
  /** Constraints of the origin tables whose shape was not recognised, as text. */
  readonly constraints: readonly ConstraintInfo[];
  /** Inferred roles still in effect on this frame, each with its source (§8.5). Replaced facts are omitted. */
  readonly inferred: readonly InferredFact[];
  /** Present and `true` when this frame is declared as an identity concordance bridge (§8.1, decision 0176). */
  readonly concordance?: boolean;
  /** Source tables scanned by this frame when catalog metadata is known (§4.4). */
  readonly sources?: readonly FrameSourceInfo[];
  /** The same as a table, for a console. */
  readonly text: string;
}

export interface DistinctValuesOptions {
  /**
   * Keeps values whose text matches. Strings and Enums only; otherwise `E-TYPE`.
   * A placeholder here is always a `String` with no domain, since it is matched
   * as text (S25). An omitted optional placeholder drops the search (S26).
   */
  readonly search?: string | Placeholder<string>;
  /** Default "prefix". */
  readonly match?: "prefix" | "contains";
  /** Default true. UTF-8 aware (S19). */
  readonly ignoreCase?: boolean;
  /** NULL is a value and is listed unless this is set (S5). */
  readonly dropNull?: boolean;
}

export interface ValueCountsOptions extends DistinctValuesOptions {
  /** Default "count": most frequent first, ties by value. */
  readonly order?: "count" | "value";
}

export type ValuesOptions = DistinctValuesOptions & {
  /** Default 100 **[HYP M3]**. Compiled as `LIMIT n + 1`, so a cut list is detected. */
  readonly limit?: number;
  /** "bounded" (default) reads at most `budget.discoveryRows`. "full" reads everything under the cost guard. */
  readonly scan?: "bounded" | "full";
  /**
   * Optional recency window (`last(window)`) over the frame's `eventTime` role (O-22, decision 0111).
   * Applied before the discovery row bound so MergeTree time keys can prune partitions/granules.
   * Marks `complete: false` because it samples a time slice of the frame (L6); requires an `eventTime` role.
   */
  readonly window?: FixedDurationInput;
} & (
  | {
      /**
       * Whether to compute and return row counts per value. Default true; set
       * false on public pages or large scans to emit `SELECT DISTINCT` without
       * disclosing volume distributions (§4.4, §12.2).
       */
      readonly counts?: true;
      /** Default "count": most frequent first, ties by value. */
      readonly order?: "count" | "value";
    }
  /** Without counts there is nothing to order by but the value. */
  | { readonly counts: false; readonly order?: "value" }
);

export interface ValueItem<V> {
  readonly value: V;
  readonly label?: string;
  readonly count?: bigint;
}

/** What a control needs (§4.4). `values` is what the frame held when read; `domain` is what the column can hold. */
export interface ValueList<V = unknown> {
  readonly column: string;
  readonly domain: Domain;
  readonly values: readonly ValueItem<V>[];
  /** `true` only if every value in the frame is listed: no limit hit, no read cut short, no search (L6). */
  readonly complete: Completeness;
  readonly readAt: string;
  readonly meta: ResultMeta;
}

export interface DescribeOptions<S extends Schema> {
  /** Default: every column. */
  readonly columns?: readonly (keyof S & string)[];
  /** How many of the most frequent values to return per column. Default 5. */
  readonly top?: number;
  /** Exact distinct counts instead of approximate ones (S11). */
  readonly exact?: boolean;
  readonly scan?: "bounded" | "full";
  /**
   * Optional recency window (`last(window)`) over the frame's `eventTime` role (O-22, decision 0111).
   * Applied before the discovery row bound and marks `complete: false` (L6); requires an `eventTime` role.
   */
  readonly window?: FixedDurationInput;
}

export interface ColumnSummary<K extends string = string> {
  readonly column: K;
  readonly typeText: string;
  readonly nulls: bigint;
  /** Float columns only. NaN is a value, so it is counted apart from NULL (S3). */
  readonly nans?: bigint;
  readonly distinct: { readonly count: bigint; readonly exact: boolean };
  /** Canonical text, exact for every type. Absent for a type with no order. */
  readonly min?: CanonicalText;
  readonly max?: CanonicalText;
  /** Numeric columns only. */
  readonly mean?: number;
  readonly top: readonly DomainValue[];
}

/** The answer of `describe()`: pandas' `describe`, per column, from one bounded read. */
export interface Profile<K extends string = string> {
  /** Rows read, which is the frame's row count only when `complete` is true. */
  readonly rows: bigint;
  readonly columns: readonly ColumnSummary<K>[];
  readonly complete: Completeness;
  /** Which figures are approximate on this run. */
  readonly approximate: readonly ("distinct" | "top")[];
  readonly readAt: string;
  readonly meta: ResultMeta;
}

/** Scalar value accepted by `frame.bind(...)`, including exact Table values (`DateValue`, `InstantValue`, `DecimalValue`). */
export type BindScalar =
  | number
  | bigint
  | string
  | boolean
  | Date
  | DateValue
  | InstantValue
  | DecimalValue;

/** Element accepted inside an array parameter bound via `frame.bind(...)`, including nullable elements and nested multidimensional arrays. */
export type BindArrayItem = BindScalar | null | readonly BindArrayItem[];

/** A value accepted by `frame.bind(...)`, including exact Table values (`DateValue`, `InstantValue`, `DecimalValue`), arrays (including nullable and nested arrays) for `isIn(param(...))` / `param(name, t.Array(...))`, and `undefined` to omit an optional parameter (S26). `null` is SQL NULL, never an omission. */
export type BindValue = BindScalar | readonly BindArrayItem[] | null | undefined;

/** Target table for compile-only `frame.insertInto(target, options?)` (decision 0150, #464). */
export type InsertIntoTarget = AnyFrame | { readonly database?: string; readonly table: string };

/** Compilation options for `frame.insertInto(target, options?)` (decisions 0150, 0224). */
export interface InsertIntoOptions {
  /** Target column list aligned positionally with the frame's output columns (defaults to output column names). */
  readonly columns?: readonly string[];
  readonly codec?: Codec;
  readonly now?: string;
  readonly rewrites?: boolean;
  /** Bind parameter values inline without a separate `.bind(...)` call (S26, decision 0224). */
  readonly params?: { readonly [param: string]: BindValue };
  readonly settings?: { readonly [name: string]: string | number | boolean };
}

/**
 * Any frame, whatever its schema. `Frame<S>` is invariant in `S`, so no frame
 * is assignable to `Frame<Schema>`: code that takes "a frame" and does not
 * need its columns takes this instead (§5.6, decisions/0091).
 */
export interface AnyFrame {
  readonly then?: never;
  untyped(): Frame<DynamicSchema>;
  cached(ttl: FixedDurationInput, options?: { readonly quantize?: FixedDurationInput }): AnyFrame;
  bind(values: { readonly [param: string]: BindValue }): AnyFrame;
  sql(options?: SqlOptions): CompiledQuery;
  /** Compiles a pure, L8-parameterized `INSERT INTO <target> (<columns>) SELECT ...` query without executing writes (L10). */
  insertInto(target: InsertIntoTarget, options?: InsertIntoOptions): CompiledQuery;
  toIR(): Plan;
  advise(): readonly Advisory[];
  checkCausal(options?: CausalCheckOptions): CausalCertificate;
  roles(): FrameRoles;
  ledger(): Ledger;
  info(): FrameInfo;
  schema(options?: ExecOptions): Promise<readonly ResultColumn[]>;
  estimate(options?: ExecOptions): Promise<Estimate>;
  explain(options?: ExecOptions & { readonly indexes?: boolean }): Promise<string>;
  collect(options?: ExecOptions & { readonly maxRows?: number }): Promise<AnyTable>;
  head(n?: number, options?: ExecOptions): Promise<AnyTable>;
  show(n?: number, options?: ExecOptions): Promise<AnyTable>;
  one(options?: ExecOptions): Promise<Readonly<Record<string, unknown>>>;
  maybeOne(options?: ExecOptions): Promise<Readonly<Record<string, unknown>> | undefined>;
  scalar(options?: ExecOptions & { readonly strict?: boolean }): Promise<unknown>;
  scalar(column: string | undefined, options?: ExecOptions & { readonly strict?: boolean }): Promise<unknown>;
  exists(options?: ExecOptions): Promise<boolean>;
  count(options?: ExecOptions): Promise<bigint>;
  stream(options?: ExecOptions): AsyncIterableIterator<AnyTable>;
  toArrow(options?: ExecOptions): Promise<Uint8Array>;
}

/** Options of `expect`: at most one of the two ways to accept a law that is not proved (§8.3). */
export type ExpectOptions =
  | { readonly check: true; readonly assume?: never }
  | { readonly assume: true; readonly check?: never };

/** Phantom brand symbol carrying statically known `entityKeys` role columns on `Frame` (decision 0233). */
export declare const entityKeysTag: unique symbol;

type ExtractRoleEntityKeys<S extends Schema, R> =
  R extends { readonly entityKeys: infer Raw }
    ? (Raw extends readonly (infer K extends keyof S & string)[]
        ? K
        : Raw extends keyof S & string
          ? Raw
          : string)
    : never;

/**
 * An immutable query plan with a static schema.
 *
 * L1: a frame is not thenable, and only the terminals perform I/O.
 * L2: columns live under `c`; no verb shares a namespace with them.
 */
export interface Frame<S extends Schema = DynamicSchema, GK extends string = any, EK extends string = string> {
  readonly then?: never;
  readonly [entityKeysTag]?: EK;
  /**
   * Frozen, null-prototype, own data properties only. Reused across
   * schema-preserving verbs, and a schema-changing verb shares the column
   * expressions it does not change (§5.1).
   */
  readonly c: RowOf<S>;
  /** For names that are not identifiers: `frame.col("http.route")`. */
  col<K extends keyof S & string>(name: K): RowOf<S>[K];

  // ---- verbs ----
  /** Keep only rows matching one or more typed predicates (combined with AND). */
  filter(...predicates: readonly Predicate<S>[]): Frame<S, GK, EK>;
  /** Filter rows using window (or mixed row/window) predicates without manual `assign -> filter -> drop` staging (decisions 0139, 0178). */
  qualify(...predicates: readonly Predicate<S>[]): Frame<S, GK, EK>;
  /** Pick output columns, compute projected expressions, rename via `{ alias: "col" }`, or mix names and `{ alias: ... }` records. */
  select<const K extends keyof S & string>(...names: SelectNames<S, K>): Frame<DynamicPick<S, K>>;
  select<R extends ExprRecord>(build: (r: RowOf<S>) => R): Frame<KeepDynamic<S, Simplify<SchemaOf<R>>>>;
  select<const R extends SelectRecord<S>>(spec: R): Frame<KeepDynamic<S, Simplify<SelectSchema<S, R>>>>;
  select<const Items extends readonly [SelectItem<S>, SelectItem<S>, ...SelectItem<S>[]]>(
    ...items: Items
  ): Frame<KeepDynamic<S, AsSchema<Simplify<MergeSelectItems<S, Items>>>>>;
  select<const Sel extends ColSelector<any>>(selector: Sel): Frame<KeepDynamic<S, ColSelectorPick<S, Sel>>>;
  select<const Items extends readonly [SelectItem<S> | ColSelector<any>, SelectItem<S> | ColSelector<any>, ...(SelectItem<S> | ColSelector<any>)[]]>(
    ...items: Items
  ): Frame<DynamicSchema>;
  /** Select every column whose name matches a regex or predicate; desugars to `select()` (throws `E-TYPE` if none match; requires a known schema, decision 0188). */
  selectMatching(pattern: RegExp | ((name: keyof S & string) => boolean)): Frame<DynamicSchema>;
  /** Remove one or more columns (or `cols.*` selectors) while keeping all remaining columns. */
  drop<const K extends keyof S & string = never>(...names: readonly K[]): Frame<DynamicOmit<S, K>>;
  drop<const Sel extends ColSelector<any>>(selector: Sel): Frame<KeepDynamic<S, ColSelectorOmit<S, Sel>>>;
  drop(...items: readonly ((keyof S & string) | ColSelector<any>)[]): Frame<DynamicSchema>;
  /** Drop every column whose name matches a regex or predicate; desugars to `drop()` (no-op if none match; requires a known schema). */
  dropMatching(pattern: RegExp | ((name: keyof S & string) => boolean)): Frame<DynamicSchema>;
  /** Rename columns in place without changing their values or order. */
  rename<const M extends { readonly [K in keyof S]?: string }>(
    names: M,
  ): Frame<KeepDynamic<S, AsSchema<Simplify<Renamed<S, M>>>>>;
  /** Rename columns via callback, regex replacement, or `{ prefix?, suffix?, match? }`; desugars to `rename()` (no-op if unchanged; requires a known schema). */
  renameWith<const P extends string = "", const Suf extends string = "">(
    options: { readonly prefix?: P; readonly suffix?: Suf; readonly match?: never },
  ): Frame<KeepDynamic<S, AsSchema<Simplify<{ readonly [K in keyof S & string as `${P}${K}${Suf}`]: S[K] }>>>>;
  renameWith(
    options: { readonly prefix?: string; readonly suffix?: string; readonly match: RegExp | ((name: keyof S & string) => boolean) },
  ): Frame<DynamicSchema>;
  renameWith(fn: (name: keyof S & string) => string): Frame<DynamicSchema>;
  renameWith(pattern: RegExp, replacement: string): Frame<DynamicSchema>;
  /** Add new computed columns or replace existing columns while keeping all others. */
  assign<R extends ExprRecord>(build: ((r: RowOf<S>) => R) | R): Frame<Assigned<S, R>, GK, EK>;
  /** Apply a transform `(expr, name) => expr` across multiple columns in one call; desugars to `assign()` (decision 0188). */
  assignEach<const K extends keyof S & string = never, Out extends RowValue = RowValue>(
    cols: readonly K[],
    fn: (col: RowOf<S>[K], name: K) => Out,
  ): Frame<AssignEachSchema<S, K, Out>, GK, EK>;
  assignEach<const Sel extends ColSelector<any>, Out extends RowValue = RowValue>(
    selector: Sel,
    fn: (col: RowOf<DynamicSchema>[string], name: keyof S & string) => Out,
  ): Frame<DynamicSchema, GK, EK>;
  assignEach(
    pattern: RegExp | ((name: keyof S & string) => boolean),
    fn: (col: RowOf<DynamicSchema>[string], name: keyof S & string) => RowValue,
  ): Frame<DynamicSchema>;
  /** Replace SQL NULLs across one or more columns in a single call; desugars to `assign()` and narrows non-null fallbacks statically (decision 0188). */
  fillNull<const R extends FillNullSpec<S>>(spec: R): Frame<FillNullSchema<S, R>, GK, EK>;
  fillNull<R extends FillNullSpec<S>>(build: (r: RowOf<S>) => R): Frame<FillNullSchema<S, R>, GK, EK>;
  /** Drop rows where any nullable column (0 args, known schema) or any named column is NULL; desugars to `filter(col.notNull())`, proves `law.notNull`, and narrows nullability to `false` (decision 0188). */
  dropNull(): Frame<DropNull<S>, GK, EK>;
  dropNull<const K extends keyof S & string>(...cols: readonly [K, ...K[]]): Frame<DropNull<S, K>, GK, EK>;
  /** Cast one or more columns via `{ [col]: TypeSpec }`; desugars to `assign(r => ({ [col]: r[col].cast(typeSpec) }))` (decision 0188). */
  cast<const R extends CastSpec<S>>(spec: R): Frame<CastSchema<S, R>, GK, EK>;
  /** Order rows explicitly by column names or `asc()`/`desc()` specs (NULLs last by default, S2). */
  sortBy(...keys: readonly SortSpec<S>[]): Frame<S, GK, EK>;
  /**
   * Lexicographic keyset cursor seek over the active `sortBy()` keys (throws `E-ORDER` if unsorted; ADR 0240).
   * Accepts a base64url cursor token string (from `table.nextCursor()` / `encodeCursor()`) or a plain object mapping
   * every sort key to a scalar value, `null`, `param()`, or `param.optional()` slot so paginated queries seal cleanly (L8, S2, S26).
   */
  after(cursor: string | CursorInput<S>): Frame<S, GK, EK>;
  /** Cap the output to at most `n` rows (with optional `offset`). */
  limit(n: number, options?: { readonly offset?: number }): Frame<S, GK, EK>;
  /**
   * First `n` rows of each group of `by` in the frame's order (`LIMIT n BY`, O-26, decision 0093).
   * Needs a total order within `by` or raises `A-NONUNIQUE-ORDER`; proves uniqueness on `by` when `n` is 1.
   */
  limitBy<const K extends keyof S & string>(n: number, options: { readonly by: K | readonly K[]; readonly offset?: number }): Frame<S, GK, EK>;
  /** Keep top `n` rows globally or per `{ by }` group (with optional `{ ties: true }` via `rank().over().le(n)`, decision 0188). */
  topN<const K extends keyof S & string = never>(
    n: number,
    orderBy: TopNOrder<S>,
    options?: TopNOptions<K>,
  ): Frame<S, GK, EK>;
  /** Deduplicate rows across all columns. */
  distinct(): Frame<S, GK, EK>;
  /**
   * Distinct values of `column` ordered by value, without counts (§4.4, §12.2).
   * Expands to `select`, `distinct` and `sortBy`, for count-free sealed option lists.
   */
  distinctValues<K extends keyof S & string>(
    column: K,
    options?: DistinctValuesOptions,
  ): Frame<{ readonly value: S[K] }>;
  /**
   * One row per value of `column` with its row count: pandas' `value_counts`.
   * It expands to a grouping, a count and a sort, so a value list compiles,
   * caches, seals and obeys row policies like any other query (§4.4).
   */
  valueCounts<K extends keyof S & string>(
    column: K,
    options?: ValueCountsOptions,
  ): Frame<{ readonly value: S[K]; readonly count: ColType<TInt<64, false>, false> }, "value">;
  /** Count rows per key group (`groupBy(keys, { dropNull }).agg({ [as]: count() })`, sorted descending by count by default, decision 0188). */
  countBy<const K extends keyof S & string, const As extends string = "count">(
    keys: readonly [K, ...K[]],
    options?: CountByOptions<As>,
  ): Frame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly [P in As]: ColType<TInt<64, false>, false> }>>, K>;
  countBy<const K extends keyof S & string>(
    ...keys: readonly [K, ...K[]]
  ): Frame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly count: ColType<TInt<64, false>, false> }>>, K>;
  countBy<const K extends keyof S & string, const As extends string = "count">(
    ...args: readonly [K, ...K[], CountByOptions<As>]
  ): Frame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly [P in As]: ColType<TInt<64, false>, false> }>>, K>;
  /**
   * Converts NaN to NULL in every float column, for pandas-style missing
   * values in one call (S3). It expands to one assignment per float column,
   * so it needs the schema: on a dynamic frame it is `E-TYPE` (§6.2).
   */
  nanToNull(): Frame<NanToNull<S>, GK, EK>;
  /**
   * Rows of the last `back` of time on the event-time column: the filter `now − back ≤ t < now`, of two relative times (§11.3).
   * On a `Date`, a date stands for the instant it begins at: 00:00 in `tz`, UTC unless given (decision 0069). On a time, a `tz`
   * is `E-TYPE`: an instant has no zone to begin in.
   */
  last(back: FixedDurationInput, options?: { readonly on?: TemporalKey<S>; readonly tz?: string }): Frame<S, GK, EK>;
  /** Group rows by key columns, `cols.*` selectors, or expressions (supporting variadic and mixed computed keys), followed by `.agg(...)` or `.count()` (S4, S5, decisions 0188, 0250). */
  groupBy<const K extends keyof S & string>(keys: K | readonly K[], options?: GroupByOptions): Grouped<S, K>;
  groupBy(selector: ColSelector<any>, options?: GroupByOptions): Grouped<S, Schema>;
  groupBy<K extends ExprRecord>(keys: (r: RowOf<S>) => K, options?: GroupByOptions): Grouped<S, SchemaOf<K>>;
  groupBy<K extends GroupKeyRecord<S>>(keys: K, options?: GroupByOptions): Grouped<S, Simplify<GroupKeyRecordSchema<S, K>>>;
  groupBy<const Items extends readonly [GroupKeyItem<S>, GroupKeyItem<S>, ...GroupKeyItem<S>[]]>(
    ...keys: Items
  ): Grouped<S, AsSchema<Simplify<MergeGroupItems<S, Items>>>>;
  groupBy<const Items extends readonly [GroupKeyItem<S>, GroupKeyItem<S>, ...GroupKeyItem<S>[]]>(
    ...args: readonly [...Items, GroupByOptions]
  ): Grouped<S, AsSchema<Simplify<MergeGroupItems<S, Items>>>>;
  groupBy<const Items extends readonly [GroupKeyItem<S> | ColSelector<any>, GroupKeyItem<S> | ColSelector<any>, ...(GroupKeyItem<S> | ColSelector<any>)[]]>(
    ...keys: Items
  ): Grouped<S, DynamicSchema>;
  groupBy<const Items extends readonly [GroupKeyItem<S> | ColSelector<any>, GroupKeyItem<S> | ColSelector<any>, ...(GroupKeyItem<S> | ColSelector<any>)[]]>(
    ...args: readonly [...Items, GroupByOptions]
  ): Grouped<S, DynamicSchema>;
  /** Reduces the whole frame to one row: `groupBy` with no keys (S4). */
  agg<R extends AggRecord>(build: ((r: RowOf<S>) => R) | R): Frame<KeepDynamic<S, Simplify<SchemaOf<R>>>>;
  /**
   * Malloy-style `nest(name, spec)` collecting nested child rows per parent group into a typed
   * `Array(Tuple(...))` column via ClickHouse `groupArray(accurateCast(tuple(...), ...))` in a single `SELECT` (ADR 0250).
   */
  nest(name: string, spec: NestSpec<S>): Frame<DynamicSchema>;
  /** Append a ratio-safe grand-total row with NULL scalar group keys to a grouped frame (re-evaluating reductions on the pre-agg input, decision 0188). */
  withTotals(): Frame<KeepDynamic<S, AsSchema<Simplify<WithTotalsSchema<S, GK>>>>>;
  /** Pivot rows into wide columns using conditional `.where(r[on].eq(val))` aggregations (auto-inferring `values` for `TEnum` columns; `agg` defaults to `count()`, decision 0188). */
  pivot<
    On extends keyof S & string,
    const By extends keyof S & string = never,
    const Vals extends readonly PivotValue<S, On>[] | undefined = undefined,
    A extends AggValue | FormulaValue = Agg<TInt<64, false>, false>,
    const Total extends string | boolean | undefined = undefined,
  >(
    options: PivotOptions<S, On, By, Vals, A, Total> & CheckPivotValues<S, On, NoInfer<Vals>>,
  ): Frame<PivotSchema<S, By, On, Vals, A, Total>, [By] extends [never] ? any : By>;
  /** Bucket timestamps into fixed or calendar intervals, followed by `.agg(...)` (`on` defaults to the frame's `eventTime` role, S16, decision 0188). */
  resample<
    On extends TemporalKey<S> = TemporalKey<S>,
    const K extends keyof S & string = never,
    const Fill extends ResampleFill = "none",
  >(
    every: DurationInput,
    options?: ResampleOptions<S, On, K, Fill>,
  ): Resampled<S, On, K, Fill>;
  /** Join two frames on keys with cardinality checks and optional point-in-time `knownAt` rules (S6–S9, S20). */
  join<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
    How extends JoinHow = "inner",
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: Frame<S2>,
    options: JoinOptions<S, S2, On, How, RS, Sel> & CheckJoinBrands<S, S2, On>,
  ): Frame<Joined<S, S2, On, How, RS, Sel>>;
  /** Sugar for `join(right, { ...options, how: "left" })` (§3.1 rule 7, decision 0080). */
  leftJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: Frame<S2>,
    options: LeftJoinOptions<S, S2, On, RS, Sel> & CheckJoinBrands<S, S2, On>,
  ): Frame<Joined<S, S2, On, "left", RS, Sel>>;
  /** Sugar for `join(right, { ...options, how: "full" })` (§3.1 rule 7, decision 0189). */
  fullJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: Frame<S2>,
    options: FullJoinOptions<S, S2, On, RS, Sel> & CheckJoinBrands<S, S2, On>,
  ): Frame<Joined<S, S2, On, "full", RS, Sel>>;
  /** Cartesian product (`CROSS JOIN`) with optional `where` filter, `suffix`, and inline right-column `select` (decision 0189). */
  crossJoin<
    S2 extends Schema,
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: Frame<S2>,
    options?: CrossJoinOptions<S, S2, RS, Sel>,
  ): Frame<Joined<S, S2, never, "inner", RS, Sel>>;
  /** Sugar for `join(right, { ...options, how: "semi" })` (§3.1 rule 7, decision 0080). */
  semiJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
  >(
    right: Frame<S2>,
    options: FilterJoinOptions<S, S2, On> & CheckJoinBrands<S, S2, On>,
  ): Frame<S, GK, EK>;
  /** Sugar for `join(right, { ...options, how: "anti" })` (§3.1 rule 7, decision 0080). */
  antiJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
  >(
    right: Frame<S2>,
    options: FilterJoinOptions<S, S2, On> & CheckJoinBrands<S, S2, On>,
  ): Frame<S, GK, EK>;
  /** Join this frame with in-memory local data via an HTTP multipart external table (or zero-IPC/temp table in `chdb`, ADR 0247). */
  joinLocal<S2 extends Schema>(
    localData: Table<S2> | LocalFrame<S2> | ExternalTable<S2>,
    on: string | Readonly<Record<string, string>> | readonly (string | Readonly<Record<string, string>>)[],
    options?: JoinLocalOptions<S2>,
  ): Frame<DynamicSchema>;
  joinLocal<Spec extends SchemaSpec>(
    localData: readonly InlineRowOf<Spec>[],
    on: string | Readonly<Record<string, string>> | readonly (string | Readonly<Record<string, string>>)[],
    options: JoinLocalOptions<SchemaOfSpec<Spec>> & { readonly schema: Spec },
  ): Frame<DynamicSchema>;
  joinLocal<Row extends object>(
    localData: readonly Row[],
    on: string | Readonly<Record<string, string>> | readonly (string | Readonly<Record<string, string>>)[],
    options?: JoinLocalOptions<InferredInlineSchema<Row>>,
  ): Frame<DynamicSchema>;
  /** Join each left row to the nearest right row in time (backward by default to prevent look-ahead; `time` defaults from left/right `eventTime` roles or accepts a shared column name, S20, decisions 0189, 0218). */
  asofJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2> = never,
    How extends "left" | "inner" = "left",
    RS extends string = "_right",
    Status extends string = never,
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: Frame<S2>,
    options?: AsofOptions<S, S2, On, How, RS, Status, Sel> & CheckJoinBrands<S, S2, On>,
  ): Frame<AsofJoined<S, S2, On, How, RS, Status, Sel>>;
  /** Vertically concatenate frames with matching column names and types (`UNION ALL`). */
  union(...others: readonly Frame<S>[]): Frame<S>;
  /** Schema-widening `UNION ALL` aligning columns by name in first-seen order (`allowMissing` defaults to `true`, decision 0178). */
  unionByName<S2 extends Schema, const AllowMissing extends boolean = true>(
    other: Frame<S2>,
    options?: UnionByNameOptions<AllowMissing>,
  ): Frame<UnionByName<S, S2, AllowMissing>>;
  unionByName<
    const Others extends readonly [Frame<any>, Frame<any>, ...Frame<any>[]],
    const AllowMissing extends boolean = true,
  >(
    ...args: readonly [...Others, UnionByNameOptions<AllowMissing>]
  ): Frame<UnionByNameMany<S, Others, AllowMissing>>;
  unionByName<const Others extends readonly [Frame<any>, Frame<any>, ...Frame<any>[]]>(
    ...others: Others
  ): Frame<UnionByNameMany<S, Others, true>>;
  /** Deduplicate rows keeping one whole row per key group (`LIMIT 1 BY`, with optional inline `{ orderBy, tieBreak }` sort, S10, decisions 0178, 0218). */
  dedup<const K extends keyof S & string>(keys: K | readonly K[], options?: DedupOptions<S>): Frame<S, GK, EK>;
  dedup<const K extends keyof S & string>(...keys: readonly [K, K, ...K[]]): Frame<S, GK, EK>;
  dedup<const K extends keyof S & string>(...args: readonly [K, K, ...K[], DedupOptions<S>]): Frame<S, GK, EK>;
  /** One row per key: the last by `orderBy`, with every column taken from that row (`key` defaults from `entityKeys`, `orderBy` defaults from `[eventTime, tieBreakSeq]`, and omitted `nulls` defaults to `"first"` so non-NULL values win over NULL, S10, decisions 0218, 0225). */
  latestBy<const K extends keyof S & string = keyof S & string>(
    options?: { readonly key?: K | readonly K[]; readonly orderBy?: OrderSpec },
  ): Frame<S, GK, EK>;
  /**
   * Expand an `Array(T)` column into one row per element (`ARRAY JOIN`, decision 0139).
   * Pass `{ as }` to emit a new column while keeping the original array; pass `{ outer: true }`
   * to retain rows with empty arrays (emitting NULL for scalar elements under every server setting, L9).
   */
  explode<const K extends keyof S & string, const As extends string = K, const Outer extends boolean = false>(
    column: K,
    options?: ExplodeOptions<As, Outer>,
  ): Frame<Exploded<S, K, As, Outer>, GK, EK>;
  /** Unpivot wide columns into long `(nameAs, valueAs)` rows via parallel ClickHouse `ARRAY JOIN`, unifying compatible column types (decision 0193). */
  unpivot<
    const Cols extends readonly [keyof S & string, ...(keyof S & string)[]] | readonly (keyof S & string)[],
    const NameAs extends string = "name",
    const ValueAs extends string = "value",
  >(
    options: UnpivotOptions<S, Cols, NameAs, ValueAs>,
  ): Frame<UnpivotSchema<S, Cols, NameAs, ValueAs>>;
  /** The extension point (§5.6): `frame.pipe(ts.ohlcv({ ... }))`. */
  pipe<Out>(fn: (frame: Frame<S, GK, EK>) => Out): Out;
  /** Apply ClickHouse `FINAL` to a direct table scan (ReplacingMergeTree/CollapsingMergeTree deduplication; fails with `E-TYPE` after other verbs, decision 0136). */
  final(): Frame<S, GK, EK>;
  /** Apply ClickHouse `SAMPLE rateOrRows [OFFSET offset]` to a direct table scan (fails with `E-TYPE` after other verbs or on views; emits `A-SAMPLE-NO-KEY` when a catalog snapshot lacks `samplingKey`, decision 0193). */
  sample(rateOrRows: number, options?: SampleOptions): Frame<S, GK, EK>;
  /** Invoke `fn(this)` synchronously for inspection (e.g. `info()`, `roles()`, `checkCausal()`, `sql()`) and return `this` unchanged (L1, L10, decision 0133). */
  tap(fn: (frame: this) => void): this;
  /**
   * The same frame with a dynamic static schema. For generic code such as
   * packs, where column names arrive as strings and `S` is a type parameter.
   */
  untyped(): Frame<DynamicSchema>;
  /**
   * States the static schema, for the TypeScript checker only. It is erased:
   * it cannot change the query, is not in the plan and is not a ledger entry.
   * A name the frame lacks is `E-NAME` at plan compile; a wrong type gives a
   * wrong static type, and the schema that arrives with the data is
   * authoritative (§5.6, §6.2).
   */
  typed<S2 extends Schema>(): Frame<S2>;

  // ---- execution options: beside the plan, never in it (§3.1) ----
  /**
   * Uses the server query cache, snapping relative times to a grid (§11.3).
   * Where the plan is finished, `Plan.quantize` is `quantize`, or the smaller
   * of `ttl` and the fixed step of the outermost `resample`, or `ttl`.
   */
  cached(ttl: FixedDurationInput, options?: { readonly quantize?: FixedDurationInput }): Frame<S, GK, EK>;
  /** Binds parameters. A name the plan does not use is `E-PARAM`, so a misspelt name cannot silently drop a filter (S26). */
  bind(values: { readonly [param: string]: BindValue }): Frame<S, GK, EK>;

  // ---- declarations: plan nodes (§3.1) ----
  /**
   * States a law about this frame, at this point in the chain, and adds an
   * `expect` node to the plan (§8.3). By default the law must be proved at
   * compile, or it is `E-LAW`. `check` allows one extra query at execution
   * instead. `assume` records it in the ledger, unverified. Verbs applied
   * afterwards build on it: an assumed uniqueness is evidence for a total
   * order (§8.4).
   */
  expect(
    law: LawSpec<keyof S & string> | readonly LawSpec<keyof S & string>[],
    options?: ExpectOptions,
  ): Frame<S, GK, EK>;
  expect(
    ...laws: readonly [LawSpec<keyof S & string>, LawSpec<keyof S & string>, ...LawSpec<keyof S & string>[]]
  ): Frame<S, GK, EK>;
  expect(
    ...args: readonly [LawSpec<keyof S & string>, LawSpec<keyof S & string>, ...LawSpec<keyof S & string>[], ExpectOptions]
  ): Frame<S, GK, EK>;
  /**
   * Declares roles for this frame from this point on, as an `annotate` node.
   * They count as annotated, and inline declared dimension `values` narrow
   * `TStr` columns to `TStr<Hint>` (§4.3).
   */
  withRoles<const R extends ScopedRoles<keyof S & string> & CheckScopedRoleKeys<R, keyof S & string>>(
    roles: R,
  ): Frame<WithRoleHints<S, R>, GK, string extends keyof S ? string : ([ExtractRoleEntityKeys<S, R>] extends [never] ? EK : ExtractRoleEntityKeys<S, R>)>;

  // ---- inspection, no network ----
  /** Compact human-readable frame summary (pipeline chain, column types, order, decision 0233). */
  toString(): string;
  /**
   * Pure (L10): it never reads the clock. Without `now`, relative times stay
   * unresolved. `rewrites: false` skips pass 2, for differential testing.
   */
  sql(options?: SqlOptions): CompiledQuery;
  /**
   * Pure (L10): compiles a parameterized `INSERT INTO <target> (<columns>) SELECT ...` statement without executing any write.
   * When `target` is a `TableRef`, validates column existence and type/nullability compatibility against its schema (`E-NAME`/`E-TYPE`).
   */
  insertInto(target: InsertIntoTarget, options?: InsertIntoOptions): CompiledQuery;
  toIR(): Plan;
  advise(): AdvisoryList;
  checkCausal(options?: CausalCheckOptions<keyof S & string>): CausalCertificate;
  roles(): FrameRoles;
  /** Everything this plan relies on without proof (§8.3). */
  ledger(): Ledger;
  /** What each column is and what values it can hold: type, roles, domain, comment, origin (§4.4). */
  info(): FrameInfo;

  // ---- inspection, one metadata request ----
  /** The server's own answer, by `DESCRIBE`. Cached by plan hash (§6.2). */
  schema(options?: ExecOptions): Promise<readonly ResultColumn[]>;
  estimate(options?: ExecOptions): Promise<Estimate>;
  /** The server's `EXPLAIN`. */
  explain(options?: ExecOptions & { readonly indexes?: boolean }): Promise<string>;

  // ---- discovery, one bounded request (§4.5) ----
  /** The values of one column in this frame, for a control. On a filtered frame, the values that remain. */
  values<K extends keyof S & string>(
    column: K,
    options?: ValuesOptions & ExecOptions,
  ): Promise<ValueList<JsOf<S[K]>>>;
  /** A summary per column: NULLs, NaNs, distinct count, range and most frequent values. */
  describe<const K extends keyof S & string = keyof S & string>(
    options?: { readonly columns?: readonly K[]; readonly top?: number; readonly exact?: boolean; readonly scan?: "bounded" | "full"; readonly window?: FixedDurationInput } & ExecOptions,
  ): Promise<Profile<K>>;

  // ---- terminals ----
  collect(options?: ExecOptions & { readonly maxRows?: number }): Promise<Table<S>>;
  /** Compiles `LIMIT n + 1` so truncation is detected. */
  head(n?: number, options?: ExecOptions): Promise<Table<S>>;
  /** As `head`, and prints (default 20 rows, matching `LocalFrame.show()` and CLI preview; decision 0217). Anything but a complete result is shown prominently. */
  show(n?: number, options?: ExecOptions): Promise<Table<S>>;
  /** Returns the single row; throws `ChdfError` (`E-LAW`) if the result has 0 rows or more than 1 row. */
  one(options?: ExecOptions): Promise<RowJs<S>>;
  /** Returns the single row, or `undefined` if empty; throws `ChdfError` (`E-LAW`) if more than 1 row. */
  maybeOne(options?: ExecOptions): Promise<RowJs<S> | undefined>;
  /** The first value of one column, or NULL when there are no rows (or throws `E-LAW` when `strict: true` and row count !== 1; decision 0219). */
  scalar<K extends keyof S & string = keyof S & string>(
    options: ExecOptions & { readonly strict: true },
  ): Promise<JsOf<S[K]>>;
  scalar<K extends keyof S & string = keyof S & string>(
    options?: ExecOptions & { readonly strict?: boolean },
  ): Promise<Js<S[K]["dtype"]> | null>;
  scalar<K extends keyof S & string = keyof S & string>(
    column: K | undefined,
    options: ExecOptions & { readonly strict: true },
  ): Promise<JsOf<S[K]>>;
  scalar<K extends keyof S & string = keyof S & string>(
    column?: K,
    options?: ExecOptions & { readonly strict?: boolean },
  ): Promise<Js<S[K]["dtype"]> | null>;
  /** Returns `true` iff the frame yields at least one row (`SELECT 1 ... LIMIT 1`, decision 0186). */
  exists(options?: ExecOptions): Promise<boolean>;
  /** Returns the exact row count of the frame as a `bigint` (`agg({ n: count() }).scalar()`, decision 0186). */
  count(options?: ExecOptions): Promise<bigint>;
  stream(options?: ExecOptions): AsyncIterableIterator<Table<S>>;
  toArrow(options?: ExecOptions): Promise<Uint8Array>;
}

// ============================================================================
// 8. Compiled queries, errors, advisories
// ============================================================================

/**
 * The codec a result travels in (§9.3). Importing `chdf` automatically
 * registers `chdf/arrow` (decision 0097); `chdf/sealed` opts into `chdf/arrow`
 * separately when Arrow is wanted. `row_binary` is the fallback,
 * `RowBinaryWithNamesAndTypes`, decoded by the core, and it is inside L4's
 * matrix (decision 0029). `json_compact` is not a result codec: no transport
 * asks for a result in it and L4 does not cover it. The member stays only
 * until the compiler stops reporting it.
 */
export type Codec = "arrow_uncompressed" | "arrow_lz4_worker" | "arrow_zstd_worker" | "row_binary" | "json_compact";

export interface BoundParam {
  readonly name: ParamName;
  readonly type: TypeText;
  /** Canonical text. The transport applies wire escaping, so any client can run the query. */
  readonly value: LiteralValue;
}

/** One SQL fragment and the plan node that produced it (§10). */
export interface SourceMapEntry {
  readonly path: NodePath;
  /** Index of the verb in the chain. */
  readonly verb: number;
  /** Half-open character range in `sql`. */
  readonly range: readonly [start: number, end: number];
}

/**
 * A placeholder the caller has yet to bind, with what a page needs to draw
 * its control (§4.4, S25, S26).
 */
export interface ParamInfo {
  readonly name: ParamName;
  readonly type: TypeText;
  /** False when created with `param.optional(...)`: omitting it matches all rows (S26). */
  readonly required: boolean;
  /** True when the parameter stands for a list, as in `isIn(param(...))`. */
  readonly many: boolean;
  /** The catalog column the parameter is compared with, when there is exactly one. */
  readonly column?: ColumnOrigin;
  /** That column's closed and declared domain. Never observed values (L14). */
  readonly domain?: Domain;
}

/**
 * The portable execution artifact (§3.1). The same plan, compiler version and
 * capabilities always produce the same `sql`.
 */
export interface CompiledQuery {
  readonly planHash: string;
  readonly irVersion: string;
  readonly compilerVersion: string;
  /** The semantic query, the same for every codec. */
  readonly sql: string;
  /** As sent: `sql` plus the transport projection for `codec` (§9.3). */
  readonly wireSql: string;
  readonly codec: Codec;
  readonly params: readonly BoundParam[];
  /**
   * Placeholders the caller has yet to bind. An optional one is emitted with
   * a presence flag, `_chdf_set_<name>`, which the caller sends as 0 or 1 (S26).
   */
  readonly unbound: readonly ParamInfo[];
  readonly settings: readonly (readonly [name: string, value: string])[];
  /** Present when every node could be typed offline (§6.2). */
  readonly schema?: readonly ResultColumn[];
  /** Nodes whose type only the server knows. */
  readonly opaque: readonly NodePath[];
  readonly map: readonly SourceMapEntry[];
  /** The instant relative times were resolved to, when `now` was given. */
  readonly asOf?: string;
  /** Relative times left unresolved because no `now` was given, each with the type to bind it as. */
  readonly relative: readonly { readonly name: ParamName; readonly type: TypeText; readonly back: FixedDuration }[];
  /** Run-time checks for laws that could not be proved, each a query of its own; `join` is set for `join({ validate: true })` checks. */
  readonly checks: readonly { readonly law: Law; readonly sql: string; readonly params: readonly BoundParam[]; readonly join?: { readonly side: "left" | "right"; readonly keys: readonly string[] } }[];
  readonly ledger: Ledger;
  /** External temporary table payloads attached by `externalTable()` / `joinLocal()` for HTTP multipart or `chdb` execution (ADR 0247). */
  readonly externalTables?: readonly ExternalTablePart[];
  /** Pretty-print `this.sql` for human reading (display-only `inlineParams` never mutates wire SQL; L8, decision 0233). */
  format(options?: { readonly indent?: number; readonly inlineParams?: boolean }): string;
  /** Returns canonical `this.sql` (decision 0233). */
  toString(): string;
}

/** Options accepted by `formatSql(sql, options?)` (decision 0233). */
export interface FormatSqlOptions {
  /** Spaces per indentation level (`0..16`, default `2`). */
  readonly indent?: number;
  /** Inline bound parameters for display only — never pass formatted output to execution (L8). */
  readonly inlineParams?: boolean;
  /** Bound parameters to substitute when `inlineParams: true`. */
  readonly params?: readonly { readonly name: string; readonly type: string; readonly value: unknown }[];
}

/** Pretty-print ClickHouse SQL onto indented lines (L10, decision 0233). */
export declare function formatSql(sql: string, options?: FormatSqlOptions): string;

export type ErrorCode =
  | "E-NAME"
  | "E-DUPCOL"
  | "E-TYPE"
  | "E-COMBO"
  | "E-ORDER"
  | "E-ROLE"
  | "E-LAW"
  /** A literal or a bound parameter outside a closed domain (S25). */
  | "E-VALUE"
  | "E-CAPABILITY"
  | "E-UNSUPPORTED-LOCAL"
  /** A required parameter with no value at execution (S26). */
  | "E-UNBOUND"
  /** A parameter used inconsistently, an optional one where nothing can be omitted, or a binding for a name the plan does not use (S26). */
  | "E-PARAM"
  /** A terminal on a frame with no connection (§4.1). */
  | "E-OFFLINE"
  | "E-UNOPENED"
  | "E-BUDGET"
  | "E-CATALOG-SIZE"
  | "E-SERVER"
  | "E-STREAM-TRUNCATED"
  /** Network failure or pre-header/total request timeout (§9.4, decision 0134). */
  | "E-NETWORK"
  /** Gateway or upstream timeout exceeded configured limit (§9.4, §12.2, decision 0147). */
  | "E-TIMEOUT"
  /** Query cancelled via AbortSignal or superseded by a newer slot request (§9.6, §9.7, decision 0134). */
  | "E-ABORTED"
  | "E-CODEC-LOSSY"
  | "E-DETACHED"
  | "E-IR"
  /** Unsupported manifest/endpoint schema version or invalid/missing detached manifest signature (§12.4, decision 0142). */
  | "E-MANIFEST"
  /** The kernel rejected a pass's output: a compiler defect, never a user error (§10). */
  | "E-INTERNAL";

export interface ChdfError extends Error {
  readonly code: ErrorCode;
  /** Index of the verb in the chain. */
  readonly verb?: number;
  readonly path?: NodePath;
  /** The offending expression, rendered as text. */
  readonly expression?: string;
  readonly suggestion?: string;
  /** For `E-SERVER`. */
  readonly server?: { readonly code: number; readonly message: string; readonly queryId: string };
  /** HTTP status code when an HTTP error response was received (§9.4, decision 0134). */
  readonly httpStatus?: number;
  /** Whether the failure is transient and safe to retry for idempotent read-only queries (§9.4, decision 0134). */
  readonly retryable?: boolean;
  /** For `E-BUDGET`. */
  readonly estimate?: Estimate;
}

export type AdvisoryCode =
  | "A-KEY-FILTER"       // no filter on leading sorting-key columns
  | "A-KEY-WRAPPED"      // a key column wrapped in a non-monotonic function
  | "A-WIDE-STRING"      // an unbounded string scan
  | "A-EXACT-LARGE"      // exact distinct or quantile over a large estimate
  | "A-RIGHT-UNFILTERED" // an unfiltered right join input
  | "A-FINAL-LARGE"      // FINAL on a large table
  | "A-FANOUT"           // a join with no uniqueness evidence on the right (S7)
  | "A-INT-WRAP"         // 64-bit arithmetic or integer sum that can wrap (S14)
  | "A-NONUNIQUE-ORDER"  // a pick made deterministic by a fallback tie-break (S10)
  | "A-ASSUMED-LAG"      // a causal result that rests on an assumed publication lag
  | "A-VALUE-OUTSIDE"    // a literal outside a declared list/range/pattern, or complete observed list (S25)
  | "A-CTE-RESCAN"       // a repeated subplan or self-join ClickHouse executes more than once (E9, §3.1)
  | "A-EWM-LARGE"        // ewm over an unpartitioned or large group where memory scales with group size (§17)
  | "A-LC-REDUNDANT-KEY" // eq combined with another comparison on the same LowCardinality key column (§17)
  | "A-MODEL-ASSUMPTION" // financial pack or plan annotation recorded a modeling assumption (§8.3, decision 0131)
  | "A-NONCAUSAL"        // explicit non-causal display adjustment or assumed causality violation (§8.2, decision 0131)
  | "A-SCHEME-MISMATCH" // join key, comparison (eq/ne/isIn), or union lines up conflicting or branded/unbranded columns (§8.1)
  | "A-VIEW-SCAN" // query scans a plain or stacked View instead of a materialized/MergeTree table (§13)
  | "A-SAMPLE-NO-KEY" // sample() scans a catalog table whose snapshot records no SAMPLE BY key (§5.2, §13, decision 0193)
  | "A-ROLLUP-DROPPED" // rollup() omitted numeric columns without a measure role (§8.1, §13, decision 0198)
  | "A-DECIMAL-SCALE" // decimal division keeps fewer than 4 decimal places (S13, §13, decision 0199)
  | "A-ROLE-DERIVED" // reduction over a single-measure derived expression whose bare column would violate E-ROLE (§8.1, §13, decision 0201)
  | "A-FEDERATED-JOIN" // join across heterogeneous remote/external and/or local sources without semi/pre-aggregation (§13, decision 0246)
  | "A-REMOTE-PUSHDOWN" // non-pushdownable predicate/expression over a federated postgres/mysql/sqlite source (§13, decision 0246)
  | "A-HIVE-PRUNING-MISSED" // Hive-partitioned S3/R2 or Iceberg/Delta Lake source scanned without pruning filter or setting (§13, decision 0246)
  | "A-GEO-COORD-ORDER" // raw ClickHouse geo/H3 function with version- or function-dependent (lat, lon) vs (lon, lat) argument/result order (§13, decision 0258)
  | "A-GEO-VERSION-BUG"; // ClickHouse geo feature affected by a known server version bug such as 26.2–26.10 POLYGON dictionary or h3PolygonToCells (§13, decision 0258)

/** Advisories never throw. */
export interface Advisory {
  readonly code: AdvisoryCode;
  readonly message: string;
  /** Branch path (`left`, `right`, `inputs[i]`, subquery `plan`) when the advisory originates inside a composite multi-branch plan; omitted on linear single-branch plans (decision 0226). */
  readonly path?: NodePath;
  readonly verb?: number;
  readonly suggestion?: string;
}

/** Result of `frame.advise()` (§13, decision 0191): a frozen array of advisories with a non-enumerable human-readable `.text` summary. */
export type AdvisoryList = readonly Advisory[] & {
  /** Human-readable summary of advisories (non-enumerable, preserving `Array.isArray`, JSON serialization, and `deepEqual` against `[]`). */
  readonly text: string;
};

/** One cell of `reductions.json` (§5.3), established by running it against the reference servers. */
export interface ReductionCell {
  readonly kernel: Kernel;
  readonly combinators: readonly ("where" | "distinct")[];
  readonly scope: "none" | "roll.time" | "roll.rows" | "cum" | "over";
  readonly result: "ok" | { readonly error: ErrorCode } | { readonly needs: string };
}

export interface ReductionMatrix {
  readonly version: string;
  readonly servers: readonly string[];
  readonly cells: readonly ReductionCell[];
}

// ============================================================================
// 9. Results
// ============================================================================

/** `true` only if the server could not have truncated silently (L6, §9.5). */
export type Completeness = true | false | "unknown";

export interface QueryProgress {
  /** Where the numbers come from: the response, a poll of the server, or the client's own count (§9.6). */
  readonly source: "server" | "polled" | "client";
  readonly elapsedMs: number;
  readonly rowsReceived: number;
  readonly rowsRead?: bigint;
  readonly bytesRead?: bigint;
  readonly totalRowsToRead?: bigint;
}

export interface ResultMeta {
  readonly queryId: string;
  readonly planHash: string;
  readonly complete: Completeness;
  /** Why `complete` is not `true`. */
  readonly incomplete?:
    | { readonly reason: "limit" }
    | { readonly reason: "overflow"; readonly modes: readonly OverflowMode[] }
    | { readonly reason: "unverified" };
  /** "arbitrary" when no sort made the order total (S2). */
  readonly order: "total" | "arbitrary";
  /** Names of columns produced by approximate reductions. */
  readonly approximate: readonly string[];
  /** The instant used for relative times (§11.3). */
  readonly asOf?: string;
  /** Which client tier answered. A server cache hit is not observable from here. */
  readonly cache: "none" | "inflight" | "memory" | "persistent";
  /** Columns whose server type differs from the offline one (§6.2). */
  readonly schemaDrift?: readonly { readonly column: string; readonly expected: string; readonly actual: string }[];
  readonly advice: readonly Advisory[];
  /** Optional: a browser cannot always obtain them. */
  readonly stats?: {
    readonly source: "server" | "polled";
    readonly elapsedMs?: number;
    readonly rowsRead?: bigint;
    readonly bytesRead?: bigint;
  };
  /** After an abort: whether the server stopped the query (§9.6). */
  readonly cancelled?: "confirmed" | "requested" | "may-still-run";
  /** Final verdicts: a law checked on this run is `checked`, no longer pending (§8.3). */
  readonly ledger: Ledger;
}

/** Physical storage of a column. Scalars and strings are typed arrays; nested types are reached with `get`. */
export type ColumnStorage =
  | { readonly kind: "int8"; readonly values: Int8Array }
  | { readonly kind: "int16"; readonly values: Int16Array }
  | { readonly kind: "int32"; readonly values: Int32Array }
  | { readonly kind: "uint8"; readonly values: Uint8Array }
  | { readonly kind: "uint16"; readonly values: Uint16Array }
  | { readonly kind: "uint32"; readonly values: Uint32Array }
  | { readonly kind: "int64"; readonly values: BigInt64Array }
  | { readonly kind: "uint64"; readonly values: BigUint64Array }
  | { readonly kind: "float32"; readonly values: Float32Array }
  | { readonly kind: "float64"; readonly values: Float64Array }
  | { readonly kind: "bool"; readonly bits: Uint8Array }
  /** Integers and decimals wider than 64 bits, plus UUID and IPv6, as little-endian 64-bit limbs (decision 0104). */
  | { readonly kind: "wide"; readonly limbs: BigUint64Array; readonly limbsPerValue: 2 | 4; readonly signed: boolean }
  /** Decoded on access. */
  | { readonly kind: "utf8"; readonly offsets: Int32Array | BigInt64Array; readonly bytes: Uint8Array }
  | { readonly kind: "dictionary"; readonly codes: Int8Array | Int16Array | Int32Array; readonly dictionary: ColumnStorage }
  | { readonly kind: "nested" };

export interface Column<C extends ColType = ColType> {
  readonly info: ResultColumn;
  readonly length: number;
  readonly nullCount: number;
  readonly storage: ColumnStorage;
  /** Present when the column has NULLs: one bit per row. */
  readonly validity?: Uint8Array;
  get(row: number): JsOf<C>;
  /**
   * Zero-copy lossless raw byte view for `String`/`FixedString` columns (such as `wkb()`,
   * `MVTEncode()`, Parquet `BYTE_ARRAY`, or Iceberg `binary`) without UTF-8 decoding or `U+FFFD`
   * replacement. Returns `null` for SQL NULL rows; throws `E-TYPE` on non-byte columns (L5, decision 0258).
   */
  getBytes(row: number): Uint8Array | null;
  /** Materializes every row as a lossless zero-copy `Uint8Array | null` view without UTF-8 decoding (L5, decision 0258). */
  toBytes(): (Uint8Array | null)[];
  /**
   * An explicit, checked conversion for chart libraries. Throws past 2^53
   * unless `allowPrecisionLoss`; throws `E-TYPE` for a non-numeric column.
   */
  toFloat64Array(options?: { readonly allowPrecisionLoss?: boolean }): Float64Array;
  /** Materializes every element into a plain JS array, preserving nulls and exact scalar wrappers. */
  toArray(): JsOf<C>[];
  [Symbol.iterator](): IterableIterator<JsOf<C>>;
}

export type RowJs<S extends Schema> = {
  readonly [K in keyof S]: JsOf<S[K]>;
};

/** Options controlling JSON-friendly row materialization (`toSerializableRows()`, `toNdjson()`). */
export interface SerializableRowsOptions {
  /**
   * How to serialize `bigint` values in JSON (L5):
   * - `"unsafe"` (default): safe integers (`±(2^53 - 1)`) serialize as JSON numbers; wider integers serialize as exact decimal strings.
   * - `"always"`: all `bigint` values serialize as exact decimal strings.
   */
  readonly bigintAsString?: "unsafe" | "always";
}

/** Options controlling lossless JSON array serialization (`toJson()`). */
export interface JsonWriteOptions extends SerializableRowsOptions {
  /** Pretty-print JSON with `2` spaces (`true`) or a custom indent width (default `false`). */
  readonly pretty?: boolean | number;
}

/** Options controlling RFC-4180 CSV / TSV serialization (`toCsv()`, `toTsv()`). */
export interface DelimitedWriteOptions {
  /** Field delimiter character (default `","` for `toCsv`, `"\t"` for `toTsv`). */
  readonly delimiter?: string;
  /** Emit header row first (default `true`). */
  readonly header?: boolean;
  /** Text emitted for `null` cells (default `""`). */
  readonly nullText?: string;
  /** Row line ending (default `"\n"`). */
  readonly lineEnding?: "\n" | "\r\n";
}

/**
 * Any columnar result, whatever its static schema. `Table<S>` is invariant in `S`;
 * schema-erased terminals on `AnyFrame` return this instead (decisions/0091).
 */
export interface AnyTable {
  readonly numRows: number;
  /** `true` when `numRows === 0` (decision 0186). */
  readonly isEmpty: boolean;
  /** The schema that arrived with the data. Authoritative (§6.2). */
  readonly columns: readonly ResultColumn[];
  readonly meta: ResultMeta;
  col(name: string): Column<ColType<ValidType, boolean>>;
  rows(): IterableIterator<Readonly<Record<string, unknown>>>;
  [Symbol.iterator](): IterableIterator<Readonly<Record<string, unknown>>>;
  at(index: number): Readonly<Record<string, unknown>> | undefined;
  first(): Readonly<Record<string, unknown>> | undefined;
  last(): Readonly<Record<string, unknown>> | undefined;
  one(): Readonly<Record<string, unknown>>;
  maybeOne(): Readonly<Record<string, unknown>> | undefined;
  map<U>(fn: (row: Readonly<Record<string, unknown>>, index: number) => U): U[];
  filter(fn: (row: Readonly<Record<string, unknown>>, index: number) => boolean): Readonly<Record<string, unknown>>[];
  /** Zero-copy row slice view `[start, end)` (supports negative indices like `Array.prototype.slice`, decision 0225). */
  slice(start?: number, end?: number): AnyTable;
  /** Zero-copy view over the first `n` rows (default `10`, decision 0225). */
  head(n?: number): AnyTable;
  toLocal(options?: LocalFrameOptions): LocalFrame<any>;
  toObjects(): Record<string, unknown>[];
  toArrays(): unknown[][];
  toSerializableRows(options?: SerializableRowsOptions): Record<string, unknown>[];
  toJson(options?: JsonWriteOptions): string;
  toCsv(options?: DelimitedWriteOptions): string;
  toNdjson(options?: SerializableRowsOptions): string;
  toMarkdown(options?: { readonly maxRows?: number }): string;
  toString(options?: { readonly maxRows?: number; readonly maxColWidth?: number }): string;
  toArrow(): Uint8Array;
  detach(): readonly ArrayBuffer[];
}

/** An immutable columnar result. Equal under every codec (L4). */
export interface Table<S extends Schema = DynamicSchema> {
  readonly numRows: number;
  /** `true` when `numRows === 0` (decision 0186). */
  readonly isEmpty: boolean;
  /** The schema that arrived with the data. Authoritative (§6.2). */
  readonly columns: readonly ResultColumn[];
  readonly meta: ResultMeta;
  col<K extends keyof S & string>(name: K): Column<S[K]>;
  /** Iterate over rows as plain `{}` objects (`Object.prototype`, own data properties; decision 0212). */
  rows(): IterableIterator<RowJs<S>>;
  [Symbol.iterator](): IterableIterator<RowJs<S>>;
  /** Return the row at `index` (supports negative indices like `Array.prototype.at`), or `undefined` if out of bounds (decision 0186). */
  at(index: number): RowJs<S> | undefined;
  /** Return the first row, or `undefined` if empty (decision 0186). */
  first(): RowJs<S> | undefined;
  /** Return the last row, or `undefined` if empty (decision 0186). */
  last(): RowJs<S> | undefined;
  /** Return the single row; throws `ChdfError` (`E-LAW`) if the table has 0 rows or more than 1 row (decision 0186). */
  one(): RowJs<S>;
  /** Return the single row, or `undefined` if empty; throws `ChdfError` (`E-LAW`) if more than 1 row (decision 0186). */
  maybeOne(): RowJs<S> | undefined;
  /** Project every row through `fn(row, index)` into an array (decision 0186). */
  map<U>(fn: (row: RowJs<S>, index: number) => U): U[];
  /** Return rows matching `fn(row, index)` as an array (decision 0186). */
  filter(fn: (row: RowJs<S>, index: number) => boolean): RowJs<S>[];
  /** Zero-copy row slice view `[start, end)` sharing underlying column buffers with an independent detach lifecycle (supports negative indices, decision 0225). */
  slice(start?: number, end?: number): Table<S>;
  /** Zero-copy view over the first `n` rows (default `10`), equivalent to `slice(0, n)` (decision 0225). */
  head(n?: number): Table<S>;
  /** Zero-copy view over the last `n` rows (default `10`, decision 0233). */
  tail(n?: number): Table<S>;
  /** Print a human-readable preview via `console.log` and return `this` (decision 0233). */
  show(options?: { readonly maxRows?: number; readonly showTypes?: boolean; readonly maxColWidth?: number }): this;
  /** Wrap this table in a synchronous in-memory `LocalFrame<S>` (throws `E-CAPABILITY` in compiler-free `chdf/sealed`, decision 0186). */
  toLocal<R extends Schema = S>(this: Table<R>, options?: LocalFrameOptions): LocalFrame<R>;
  /** Plain `{}` row objects suitable for charting/table libraries (`hasOwnProperty` works; decision 0212). */
  toObjects(): RowJs<S>[];
  /** Row-major array-of-arrays in `columns` order. */
  toArrays(): unknown[][];
  /** Plain JSON-safe row objects (`bigint`, `DecimalValue`, `InstantValue`, `DateValue`, `Map` normalized) suitable for `JSON.stringify()` or `Response.json()` (L5, L10, decision 0212). */
  toSerializableRows(options?: SerializableRowsOptions): Record<string, unknown>[];
  /** Serialize to a lossless JSON array string (L5, L10, decision 0212). */
  toJson(options?: JsonWriteOptions): string;
  /** Serialize to RFC-4180 CSV text without float precision loss (L5, L10, decision 0212). */
  toCsv(options?: DelimitedWriteOptions): string;
  /** Serialize to lossless newline-delimited JSON (NDJSON / JSONEachRow) (L5, L10, decision 0212). */
  toNdjson(options?: SerializableRowsOptions): string;
  /** GitHub-Flavored Markdown table formatting (L10). */
  toMarkdown(options?: { readonly maxRows?: number }): string;
  /** Escaped HTML table formatting for Jupyter notebooks (L10, decision 0233). */
  toHtml(options?: { readonly maxRows?: number; readonly showTypes?: boolean; readonly maxColWidth?: number }): string;
  toString(options?: { readonly maxRows?: number; readonly maxColWidth?: number }): string;
  toArrow(): Uint8Array;
  /**
   * Encode the last row's values for `keys` into a lossless base64url cursor token (`null` when empty, L5, ADR 0240).
   * Works on core, local, and compiler-free `@chdf/chdf/sealed` results.
   */
  nextCursor<K extends keyof S & string>(keys: readonly [K, ...K[]] | readonly K[]): string | null;
  /**
   * Hands the underlying buffers to the caller, for transfer to another
   * thread, and invalidates this table: any later use is `E-DETACHED`. A
   * buffer has one owner; crossing a thread moves it and never copies (§9.7).
   */
  detach(): readonly ArrayBuffer[];
}

// ============================================================================
// 10. Connection, transport, capabilities
// ============================================================================

export type OverflowMode =
  | "result"
  | "read"
  | "read_leaf"
  | "timeout"
  | "group_by"
  | "sort"
  | "join"
  | "distinct"
  | "set"
  | "transfer";

/** One overflow mode as probed (§9.5). Reported one by one, never as a single flag. */
export interface OverflowState {
  readonly mode: OverflowMode;
  readonly value: string;
  readonly limit: CanonicalText | null;
  readonly changeable: boolean;
  /** True when the mode returns partial results, has a finite limit, and cannot be set to throw. */
  readonly canTruncate: boolean;
}

export interface SettingState {
  readonly name: string;
  readonly value: string;
  readonly changeable: boolean;
}

/** What the probe found (§9.1). Behaviour is probed, not version numbers. */
export interface Capabilities {
  readonly serverVersion: string;
  readonly serverTimeZone: string;
  readonly multiReplica: boolean | "unknown";
  /** Whether this origin can read the server's response headers. */
  readonly headersReadable: boolean;
  readonly framedResponses: boolean;
  readonly exceptionTag: boolean;
  readonly codec: Codec;
  readonly dictionaryEncoding: boolean;
  readonly httpCompression: boolean;
  readonly serverQueryCache: boolean;
  readonly nullSafeJoin: boolean;
  readonly cancel: "on-disconnect" | "kill-query" | "none";
  readonly overflow: readonly OverflowState[];
  readonly settings: readonly SettingState[];
}

export interface DoctorReport {
  readonly capabilities: Capabilities;
  readonly fallbacks: readonly {
    readonly capability: string;
    readonly using: string;
    readonly reason: string;
    /** The profile statement that would close the gap. */
    readonly fix?: string;
  }[];
  /** The whole report as text, for a console. */
  readonly text: string;
  /** Non-fatal configuration diagnostics (for example `{ token }` auth disabling persistent OPFS cache without `cache.identity`). */
  readonly warnings?: readonly string[];
}

export type Auth =
  | { readonly basic: { readonly user: string; readonly password: string } }
  /** Shorthand for `{ basic: { user, password } }` sending an HTTP `Authorization: Basic` header (§9.2, decision 0186). */
  | { readonly user: string; readonly password: string }
  | { readonly headers: { readonly user: string; readonly key: string } }
  /**
   * Static bearer token string or bearer token provider, only where the deployment accepts bearer tokens **[OPEN O-7]** (§9.2, §12.3, decision 0186).
   * Function providers are invoked with `{ forceRefresh: true }` at most once per request after HTTP `401` (decision 0146);
   * providers SHOULD coalesce concurrent refreshes via single-flight deduplication.
   */
  | { readonly token: string | ((options?: { readonly forceRefresh?: boolean }) => string | Promise<string>) };

/** A sealed query invoked by its hash: parameters only, no SQL (§12.2). An optional parameter that is omitted is left out of `params` (S26). */
export interface SealedCall {
  readonly hash: string;
  readonly params: readonly BoundParam[];
}

export interface TransportRequest {
  readonly queryId: string;
  readonly query: CompiledQuery | SealedCall;
  /** Buffer the response so a failure arrives as a real HTTP error (§9.4). */
  readonly small: boolean;
  readonly signal?: AbortSignal;
  /** Per-request override for pre-header timeout (§9.4, decision 0134). */
  readonly headerTimeout?: FixedDurationInput;
  /** Per-request override for total wall-clock timeout (§9.4, decision 0134). */
  readonly timeout?: FixedDurationInput;
  /** Per-request attribution text appended to ClickHouse `log_comment` when changeable (§9.2, decision 0134). */
  readonly logComment?: string;
  /** Per-request HTTP headers merged over transport headers (§9.2, decision 0134). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional validated lowercase W3C Trace Context `traceparent` header forwarded on the HTTP request (§9.2, decision 0146). */
  readonly traceparent?: string;
  /** Per-request retry policy override (§9.2, decision 0174). */
  readonly retry?: boolean | RetryOptions;
}

export interface TransportResponse {
  readonly codec: Codec;
  /** Result bytes, already checked for mid-stream failure by the tiers of §9.4. */
  readonly batches: AsyncIterable<Uint8Array>;
  readonly progress?: AsyncIterable<QueryProgress>;
}

/** Lifecycle phase emitted by `ConnectOptions.onEvent` during async query execution (§9.2, decisions 0146, 0174). */
export type QueryEventType = "start" | "attempt" | "retry" | "headers" | "end" | "error" | "warning";

/** Operation category recorded on `QueryEvent` (§9.2, decision 0174). */
export type QueryOperation =
  | "collect"
  | "stream"
  | "schema"
  | "explain"
  | "estimate"
  | "describe"
  | "values"
  | "check"
  | "introspect"
  | "exec"
  | "insert";

/** Parsed summary fields extracted from `X-ClickHouse-Summary` (or framed terminal progress). */
export interface QuerySummary {
  readonly elapsedMs?: number;
  readonly rowsRead?: bigint;
  readonly bytesRead?: bigint;
}

/** Structured runtime observability event emitted via `ConnectOptions.onEvent` (§9.2, decisions 0146, 0174). */
export interface QueryEvent {
  readonly type: QueryEventType;
  readonly queryId: string;
  readonly planHash?: string;
  /** Operation kind (`collect`, `stream`, `schema`, `explain`, `estimate`, `describe`, `values`, `check`, `introspect`, `exec`). */
  readonly operation?: QueryOperation;
  /** Cache source (`"memory"`, `"persistent"`, `"inflight"`, or `"none"`). */
  readonly cache?: "memory" | "persistent" | "inflight" | "none";
  /** Wire codec selected for execution (for example `"arrow_zstd_worker"`, `"arrow_lz4_worker"`, `"arrow_uncompressed"`, `"row_binary"`). */
  readonly codec?: string;
  /** 1-based attempt number when in the HTTP attempt lifecycle. */
  readonly attempt?: number;
  /** Wall-clock milliseconds elapsed since query execution started (`0` on `"start"`). */
  readonly elapsedMs: number;
  /** Milliseconds spent waiting for HTTP response headers (present on `"headers"` and HTTP `"end"`). */
  readonly headersMs?: number;
  /** Milliseconds spent reading the HTTP response body (present on `"end"`). */
  readonly bodyMs?: number;
  /** Milliseconds spent decoding result columns/batches (present on `"end"`). */
  readonly decodeMs?: number;
  /** Encoded result wire byte count (present on `"end"`). */
  readonly bytes?: number;
  /** Result row count (present on `"end"`). */
  readonly rows?: number;
  /** Parsed server execution summary (`X-ClickHouse-Summary` or framed terminal progress). */
  readonly summary?: QuerySummary;
  /** HTTP status code returned by ClickHouse (when headers arrived or status error was raised). */
  readonly httpStatus?: number;
  /** Retry backoff delay in milliseconds (present on `"retry"`). */
  readonly delayMs?: number;
  /** Human-readable diagnostic detail (present on `"warning"`). */
  readonly message?: string;
  /** Error instance or triggering failure (present on `"error"`, or triggering error on `"retry"`). */
  readonly error?: unknown;
}

/**
 * Everything above the transport runs offline against a catalog snapshot.
 *   direct     the page holds the credential
 *   endpoint   the page calls sealed queries only
 *   gateway    your proxy holds the credential
 *   mock       tests
 */
export interface Transport {
  readonly kind: "direct" | "endpoint" | "gateway" | "mock";
  probe(signal?: AbortSignal): Promise<{ readonly capabilities: Capabilities; readonly catalog?: CatalogSnapshot }>;
  execute(request: TransportRequest): Promise<TransportResponse>;
}

/** Bounded retry policy with exponential backoff and full jitter for idempotent read-only HTTP requests (§9.2, decisions 0134, 0174). */
export interface RetryOptions {
  /** Maximum total attempts including the initial try (integer >= 1). Default 3. */
  readonly maxAttempts?: number;
  /** Initial backoff delay in milliseconds before the first retry (integer >= 0). Default 150. */
  readonly baseDelayMs?: number;
  /** Upper bound on backoff delay in milliseconds, including `Retry-After` clamping. Default 2000. */
  readonly maxDelayMs?: number;
  /** Optional predicate invoked for retryable errors before scheduling a backoff wait (1-based `attempt`). */
  readonly retryOn?: (error: ChdfError, attempt: number) => boolean;
}

/** Snapshot of runtime cache usage and hit/miss counters for a connection or sealed client (decision 0174). */
export interface CacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly entries: number;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly persistentEnabled: boolean;
  readonly schemaEntries?: number;
  readonly estimateEntries?: number;
}

/** Optional filter selecting cached entries to evict cleanly via {@link CacheHandle.invalidate}. */
export interface CacheInvalidationFilter {
  readonly planHash?: string;
  readonly alias?: string;
}

/** Runtime cache inspection and invalidation handle exposed on {@link Connection} and {@link SealedClient} (decision 0174). */
export interface CacheHandle {
  /** Return current cache hit/miss counters, active entry count, live byte footprint, and capacity. */
  stats(): CacheStats;
  /** Evict cached entries matching `predicate` (or all entries when omitted) from memory and persistent stores; returns memory entries removed. */
  invalidate(predicate?: CacheInvalidationFilter): number;
  /** Remove all cached entries (results and bounded metadata) from memory and persistent stores. */
  clear(): void;
}

/** Everything a cached result is keyed by (§11.2). Two identities never share an entry. */
export interface CacheKey {
  readonly planHash: string;
  readonly params: readonly BoundParam[];
  readonly endpoint: string;
  readonly identity: string;
  readonly catalogVersion: string;
  readonly settings: readonly (readonly [name: string, value: string])[];
  readonly compilerVersion: string;
}

/** Options for `connect(url, options?)`, shared by `ConnectOptions` and `ConnectFromEnvOptions` (decision 0186). */
export interface ConnectUrlOptions {
  readonly auth?: Auth;
  /** The eager scope: tables here get their columns at connect (§4). */
  readonly databases?: readonly string[];
  /** A `chdf pull` snapshot (or raw JSON import). Every table in it is eager, with no introspection request. */
  readonly snapshot?: CatalogSnapshotInput;
  readonly transport?: Transport;
  readonly budget?: QueryBudget;
  readonly cache?: {
    readonly memoryBytes?: number;
    /** Stores results at rest. Off unless set; cleared on disconnect and on identity change (§11.2). */
    readonly persistent?: boolean;
    /** Explicit stable identity partition for persistent OPFS caching (required for `{ token }` auth to persist across reloads; decision 0141). */
    readonly identity?: string;
  };
  readonly roles?: readonly RoleOverlayInput[];
  /**
   * How observed values get loaded (§4.5).
   *   "explicit"   the default: only `chdf.observe(tables)` or a profiled snapshot loads them
   *   "auto"       `connect()` reads the eager scope and `open()` reads the rest, one bounded
   *                request per table, up to `budget.discoveryTables`
   * Automatic reads never fail the connection: a table that could not be
   * read is left unobserved. No effect under the `endpoint` transport.
   */
  readonly observe?: "explicit" | "auto";
  /** Queries in flight at once. Default 4 **[HYP]**. */
  readonly concurrency?: number;
  /**
   * How long a response body may go without a byte before the read fails with
   * `E-STREAM-TRUNCATED` (§9.4). The clock starts when the response's headers
   * have arrived and starts again at every chunk. Default `"30s"`.
   */
  readonly idleTimeout?: FixedDurationInput;
  /** Bounded retry policy for idempotent read-only HTTP requests (§9.2, decision 0134). Pass `false` to disable. */
  readonly retry?: boolean | RetryOptions;
  /** Maximum time to wait for HTTP response headers on each attempt (§9.4, decision 0134). */
  readonly headerTimeout?: FixedDurationInput;
  /** Maximum total wall-clock time for a request across retries and body transfer (§9.4, decision 0134). */
  readonly timeout?: FixedDurationInput;
  /** Extra attribution text appended to ClickHouse `log_comment` alongside `chdf:<planHash>` when changeable (§9.2, decision 0134). */
  readonly logComment?: string;
  /** Additional HTTP headers merged onto every direct transport request (§9.2, decision 0134). Cannot override auth or content-type headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Default ClickHouse settings applied when probed as `changeable` on the server (§9.1, §9.2, L9, decision 0134). */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** Custom Fetch implementation (e.g. `undici` agent, mTLS/CA, proxy, or instrumentation) for direct transport (§9.2, decision 0146). */
  readonly fetch?: typeof globalThis.fetch;
  /** Structured query execution lifecycle callback (§9.2, decision 0146). Synchronous callback exceptions are isolated and ignored. */
  readonly onEvent?: (event: QueryEvent) => void;
  /** Default lowercase W3C Trace Context `traceparent` string or per-query factory (§9.2, decision 0174); overridable by `ExecOptions.traceparent`. */
  readonly traceparent?: string | (() => string | undefined);
  /** ArrowStream wire compression negotiation preference (`"auto"` prefers `"zstd"`, then `"lz4"`; default `"none"`, decision 0174). */
  readonly arrowCompression?: "auto" | "zstd" | "lz4" | "none";
  /** Transmit `param_*` values in a `multipart/form-data` body instead of URL query parameters (§12.6, decision 0147). */
  readonly paramsInBody?: boolean;
  /** Default ClickHouse database for direct HTTP requests and introspection (§9.2, L8, decision 0169). */
  readonly database?: string;
  /** Maximum cumulative serialized byte size of HTTP multipart external tables (default 16 MiB, throws `E-BUDGET`, ADR 0247). */
  readonly maxExternalBytes?: number;
  /** Maximum cumulative row count of HTTP multipart external tables (default 100,000, throws `E-BUDGET`, ADR 0247). */
  readonly maxExternalRows?: number;
}

export interface ConnectOptions extends ConnectUrlOptions {
  readonly url: string;
}

/** Options accepted by `connectFromEnv(options?)` (decision 0186). Explicit fields override `CHDF_*` environment variables. */
export interface ConnectFromEnvOptions extends ConnectUrlOptions {
  /** Override `CHDF_URL` environment variable when provided. */
  readonly url?: string;
}

/** One table in `chdf.info()`. */
export interface TableSummary extends TableName {
  readonly engine: string;
  readonly comment?: string;
  readonly sortingKey: readonly string[];
  readonly partitionKey?: string;
  readonly rows?: CanonicalText;
  readonly bytes?: CanonicalText;
  /** False for a name-only handle outside the eager scope (§4.1). */
  readonly opened: boolean;
  /** When this table's observations were read. Absent when none are loaded (§4.5). */
  readonly observedAt?: string;
  /** Absent until opened. */
  readonly columns?: number;
  /** Present and `true` when this entry is a View / MV / RMV / LiveView / WindowView (§4.1). */
  readonly isView?: boolean;
  /** Classification for view-backed entries (§4.1). */
  readonly viewKind?: ViewKind;
  /** View lineage and refresh cadence metadata for view-backed entries (§4.1, decision 0176). */
  readonly viewMeta?: ViewMeta;
  /** Present on storage target tables populated by a Refreshable Materialized View (§4.1). */
  readonly rmvSourceView?: RmvSourceInfo;
  /** MergeTree projections extracted from DDL (§4.1, decision 0176). */
  readonly projections?: readonly ProjectionInfo[];
  /** Data-skipping indexes extracted from DDL (§4.1, decision 0176). */
  readonly skipIndexes?: readonly SkipIndexInfo[];
  /** Present and `true` when this table is declared as an identity concordance bridge (§8.1, decision 0176). */
  readonly concordance?: boolean;
  /** Active identifier numbering schemes `[column, scheme]` declared or inferred on this table (§8.1, decision 0176). */
  readonly identifiers?: readonly (readonly [column: string, scheme: string])[];
}

/** What is here, from metadata alone (§4.4). */
export interface CatalogInfo {
  readonly tables: readonly TableSummary[];
  readonly dictionaries: readonly DictionaryInfo[];
  /** ClickHouse server version recorded in the catalog snapshot when known (decision 0258). */
  readonly serverVersion?: string;
  /** The same as a table, for a console. */
  readonly text: string;
}

/** A catalog entry. Outside the eager scope it is name-only until opened. */
export interface TableHandle<S extends Schema = DynamicSchema> {
  readonly database: string;
  readonly table: string;
  readonly opened: boolean;
  /** Reads the table's columns. The memoised promise is cleared on rejection. */
  open(): Promise<Frame<S>>;
}

/**
 * A table reached through the catalog. Before `open()` on a name-only handle,
 * `c` is empty and every verb and terminal throws `E-UNOPENED`. A table
 * described by a snapshot is always open.
 */
export type CatalogTable<S extends Schema = DynamicSchema, EK extends string = string> = Frame<S, any, EK> & TableHandle<S>;

/** Static types of a catalog, as `chdf pull` generates them. */
export type CatalogTypes = { readonly [database: string]: { readonly [table: string]: Schema } };
export type DynamicCatalog = { readonly [database: string]: { readonly [table: string]: DynamicSchema } };

type TableEntityKeys<Sem, DB extends PropertyKey, T extends PropertyKey> =
  [SemanticCatalogTypes] extends [Sem]
    ? string
    : DB extends keyof Sem
      ? (T extends keyof Sem[DB]
          ? ("entityKeys" extends keyof Sem[DB][T]
              ? (NonNullable<Sem[DB][T]["entityKeys"]> extends infer EK extends string ? EK : string)
              : string)
          : string)
      : string;

type LookupCatalogTable<C extends CatalogTypes, D extends string, T extends string, Sem = SemanticCatalogTypes> =
  string extends keyof C
    ? TableHandle
    : string extends D
      ? TableHandle
      : string extends T
        ? TableHandle
        : D extends keyof C
          ? T extends keyof C[D]
            ? CatalogTable<C[D][T], TableEntityKeys<Sem, D, T>>
            : TableHandle
          : TableHandle;

/** Qualified `"database.table"` shorthand name accepted by `tableRef()` and `Catalog.table()` (decision 0191). */
export type QualifiedTableName = `${string}.${string}`;

type LookupQualifiedTable<C extends CatalogTypes, Q extends string, Sem = SemanticCatalogTypes> =
  Q extends `${infer D}.${infer T}` ? LookupCatalogTable<C, D, T, Sem> : TableHandle;

/**
 * The offline half of a connection (§4.1, L10): the data model over a catalog
 * snapshot. Nothing here performs I/O. Frames built from it compile, check
 * and seal with no server; a terminal on one is `E-OFFLINE` until the frame
 * is attached to a connection.
 */
export interface Catalog<C extends CatalogTypes = DynamicCatalog, Sem = SemanticCatalogTypes> {
  /** Frozen, null-prototype namespaces: `db.<database>.<table>` is a `Frame`. Its columns are `frame.c.<col>` (L2). */
  readonly db: 0 extends 1 & C
    ? { readonly [D: string]: { readonly [Tbl: string]: CatalogTable<DynamicSchema, string> } }
    : { readonly [D in keyof C]: { readonly [Tbl in keyof C[D]]: CatalogTable<C[D][Tbl], TableEntityKeys<Sem, D, Tbl>> } };
  readonly catalogVersion: string;
  /** A table by `"database.table"` shorthand or `(database, table)`, preserving static table types for known catalog literals (decision 0191). */
  table<const Q extends QualifiedTableName>(qualified: Q): LookupQualifiedTable<C, Q, Sem>;
  table<const D extends string, const Tbl extends string>(database: D, table: Tbl): LookupCatalogTable<C, D, Tbl, Sem>;
  /**
   * A frame over a validated plan (L11, §12.3). Names resolve against this
   * catalog at compile.
   */
  frame<S extends Schema = DynamicSchema>(plan: Plan): Frame<S>;
  /** A view of this catalog with more roles declared. The original is unchanged. */
  annotate(overlays: readonly RoleOverlayInput[]): this;
  /** Every table and dictionary the catalog knows. No request (§4.4). */
  info(): CatalogInfo;
}

/** The data model of a `chdf pull` snapshot, with no connection and no request (§4.1). */
export declare function catalog<C extends CatalogTypes = DynamicCatalog, Sem = SemanticCatalogTypes>(
  snapshot: CatalogSnapshotInput,
  options?: { readonly roles?: readonly RoleOverlayInput[] },
): Catalog<C, Sem>;

/** Cell value accepted by `Connection.inline()` for a declared column type spec `TS` (decision 0186). */
export type InlineInputOf<TS extends TypeSpec<ValidType, boolean>> =
  TS extends TypeSpec<infer T, infer N>
    ? ([Lit<T>] extends [never] ? unknown : Lit<T>) | (N extends true ? null | undefined : never)
    : unknown;

/** Row object shape accepted by `Connection.inline(rows, columns)` (nullable columns may be `null` or omitted, decision 0186). */
export type InlineRowOf<Spec extends SchemaSpec> =
  { readonly [K in keyof Spec as Spec[K] extends TypeSpec<ValidType, true> ? never : K]: InlineInputOf<Spec[K]> } &
  { readonly [K in keyof Spec as Spec[K] extends TypeSpec<ValidType, true> ? K : never]?: InlineInputOf<Spec[K]> };

type IsNullableValue<V> = null extends V ? true : undefined extends V ? true : false;

type InferredInlineScalar<V> =
  0 extends 1 & V ? TAny :
  unknown extends V ? TAny :
  [NonNullable<V>] extends [never] ? TStr :
  [NonNullable<V>] extends [boolean] ? TBool :
  [NonNullable<V>] extends [bigint] ? TInt<64, true> :
  [NonNullable<V>] extends [number] ? TFloat :
  [NonNullable<V>] extends [string] ? TStr :
  [NonNullable<V>] extends [Date | InstantValue] ? TTime :
  [NonNullable<V>] extends [DateValue] ? TDate :
  [NonNullable<V>] extends [DecimalValue] ? TDecimal :
  [NonNullable<V>] extends [readonly unknown[]] ? TAny :
  [NonNullable<V>] extends [ReadonlyMap<unknown, unknown>] ? TAny :
  [NonNullable<V>] extends [Readonly<Record<string, unknown>>] ? TJson :
  TAny;

/** Column type inferred statically from a JS row cell value `V` (1-level non-recursive, decisions 0186, 0219, 0231). */
export type InferredInlineCol<V> =
  0 extends 1 & V ? ColType<TAny, boolean> :
  unknown extends V ? ColType<TAny, boolean> :
  [NonNullable<V>] extends [never] ? ColType<TStr, true> :
  [NonNullable<V>] extends [boolean] ? ColType<TBool, IsNullableValue<V>> :
  [NonNullable<V>] extends [bigint] ? ColType<TInt<64, true>, IsNullableValue<V>> :
  [NonNullable<V>] extends [number] ? ColType<TFloat, IsNullableValue<V>> :
  [NonNullable<V>] extends [string] ? ColType<TStr, IsNullableValue<V>> :
  [NonNullable<V>] extends [Date | InstantValue] ? ColType<TTime, IsNullableValue<V>> :
  [NonNullable<V>] extends [DateValue] ? ColType<TDate, IsNullableValue<V>> :
  [NonNullable<V>] extends [DecimalValue] ? ColType<TDecimal, IsNullableValue<V>> :
  [NonNullable<V>] extends [readonly (infer E)[]] ? ColType<TArray<InferredInlineScalar<E>, IsNullableValue<E>>, IsNullableValue<V>> :
  [NonNullable<V>] extends [ReadonlyMap<infer K, infer MV>] ? ColType<TMap<InferredInlineScalar<K>, InferredInlineScalar<MV>, IsNullableValue<MV>>, IsNullableValue<V>> :
  [NonNullable<V>] extends [Readonly<Record<string, unknown>>] ? ColType<TJson, IsNullableValue<V>> :
  ColType<TAny, boolean>;

type UnionKeys<T> = T extends object ? keyof T & string : never;
type UnionProp<T, K extends PropertyKey> = T extends object ? (K extends keyof T ? T[K] : undefined) : never;

/** Schema inferred statically by `Connection.inline(rows)`, `toLocal(rows)`, `fromRows(rows)`, and `fromJson(rows)` (decisions 0186, 0219, 0231). */
export type InferredInlineSchema<Row extends object> =
  [Row] extends [never]
    ? DynamicSchema
    : string extends UnionKeys<Row>
      ? DynamicSchema
      : { readonly [K in UnionKeys<Row>]: InferredInlineCol<UnionProp<Row, K>> };

type StripBom<S extends string> = S extends `\uFEFF${infer R}` ? R : S;
type FirstLine<S extends string> =
  S extends `${infer L}\n${string}`
    ? (L extends `${infer R}\r${string}` ? R : L)
    : (S extends `${infer R}\r${string}` ? R : S);
type BadHeaderChar = '"' | "'" | " " | "\t" | "\r" | "\n" | "\\";
type IsValidHeaderName<S extends string> =
  S extends "" ? false :
  S extends `${string}${BadHeaderChar}${string}` ? false :
  true;
type IsUnionString<T, U = T> = T extends U ? ([U] extends [T] ? false : true) : never;
type SplitHeaderCols<
  Line extends string,
  Delim extends string,
  Acc extends readonly string[] = [],
> =
  Acc["length"] extends 32
    ? readonly []
    : Line extends `${infer Head}${Delim}${infer Tail}`
      ? IsValidHeaderName<Head> extends true
        ? Head extends Acc[number]
          ? readonly []
          : SplitHeaderCols<Tail, Delim, readonly [...Acc, Head]>
        : readonly []
      : IsValidHeaderName<Line> extends true
        ? Line extends Acc[number]
          ? readonly []
          : readonly [...Acc, Line]
        : readonly [];

/**
 * Bounded (≤ 32 unique unquoted simple header names) literal schema extracted from the
 * first line of CSV/TSV text (decision 0231). Falls back to `DynamicSchema` for widened
 * `string`, literal unions, quoted/spaced/empty/duplicate headers, or > 32 columns.
 */
export type DelimitedHeaderSchema<Text extends string, Delim extends string = ","> =
  string extends Text
    ? DynamicSchema
    : IsUnionString<Text> extends true
      ? DynamicSchema
      : SplitHeaderCols<FirstLine<StripBom<Text>>, Delim> extends infer Cols extends readonly string[]
        ? Cols["length"] extends 0
          ? DynamicSchema
          : { readonly [K in Cols[number]]: ColType<TAny, boolean> }
        : DynamicSchema;

/** Options shared by `Connection.insert()` and `Connection.exec()` write operations (decision 0238). */
export interface WriteOptions {
  /** Cancellation signal for the write request. */
  readonly signal?: AbortSignal;
  /** Explicit ClickHouse `query_id` (single-line safe ASCII token). */
  readonly queryId?: string;
  /** Per-request ClickHouse settings (L8/L9 validated). */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** Per-request HTTP headers merged over transport headers (direct HTTP transport). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Per-request pre-header timeout. */
  readonly headerTimeout?: FixedDurationInput;
  /** Per-request total wall-clock timeout. */
  readonly timeout?: FixedDurationInput;
  /** Per-request `log_comment` attribution string. */
  readonly logComment?: string;
  /** Optional validated lowercase W3C Trace Context `traceparent` header. */
  readonly traceparent?: string;
}

/** One validation failure collected during `Connection.insert()` (ADR 0250). */
export interface InsertCellError {
  readonly rowIndex: number;
  readonly column: string;
  readonly rule: "type" | "value" | "range" | "precision" | "enum" | "null" | "name" | "dupcol" | "check" | "default";
  readonly message: string;
  readonly code: ErrorCode;
  readonly value?: unknown;
}

/** One invalid row routed to quarantine / dead-letter during `Connection.insert()` (ADR 0250). */
export interface QuarantinedRow {
  readonly rowIndex: number;
  readonly row: Readonly<Record<string, unknown>>;
  readonly errors: readonly InsertCellError[];
}

/**
 * Dead-letter sink for `Connection.insert({ onInvalidRow: "quarantine", deadLetter })` (ADR 0250).
 * When `table` is provided, rows are inserted as `JSONEachRow` into columns
 * `(source_table String, row_index UInt64, raw_row String, errors String)` using L8 identifier quoting.
 */
export interface DeadLetterSink {
  readonly table?: string | readonly [string, string] | TableName | AnyFrame;
  readonly handler?: (rows: readonly QuarantinedRow[]) => void | Promise<void>;
}

/** Client-side CHECK constraint rule supplied to `Connection.insert({ checks })` (ADR 0250). */
export interface InsertCheckRule {
  readonly name: string;
  readonly kind?: "check" | "assume";
  readonly expression?: string;
  readonly test?: (row: Readonly<Record<string, unknown>>) => boolean;
}

/** Options for `Connection.insert(table, data, options?)` (decisions 0238, 0250). */
export interface InsertOptions extends WriteOptions {
  /** Maximum rows per batch when inserting rows, a `Table`, or an `AsyncIterable`. Default `10000`. */
  readonly batchRows?: number;
  /** Explicit target column list aligned with row/table columns (validated against target schema). */
  readonly columns?: readonly string[];
  /** Enable ClickHouse asynchronous inserts (`async_insert = 1` / `0`). */
  readonly asyncInsert?: boolean;
  /** Wait for asynchronous insert flush (`wait_for_async_insert = 1` / `0`). */
  readonly waitForAsyncInsert?: boolean;
  /** Override wire format (`"arrow"` default for HTTP when Arrow codec is registered; `"json"` fallback). */
  readonly format?: "arrow" | "json";
  /** Validation mode: `"strict"` (default, rejects lossy coercions & precision truncation) or `"lax"` (safe documented coercions). */
  readonly validate?: "strict" | "lax";
  /** Input key -> target column name mapping applied before schema validation. */
  readonly aliases?: Readonly<Record<string, string>>;
  /** Policy when one or more rows fail validation: `"throw"` (default), `"skip"`, or `"quarantine"`. */
  readonly onInvalidRow?: "throw" | "skip" | "quarantine";
  /** Dead-letter table and/or async callback invoked with quarantined rows when `onInvalidRow: "quarantine"`. */
  readonly deadLetter?: DeadLetterSink;
  /** Additional client-side CHECK rules evaluated against each validated row (zero `eval`, L10/L11 safe). */
  readonly checks?: readonly InsertCheckRule[];
  /** Enforce table `CHECK` constraints (from `defineTable().tableDef` or `TableInfo.constraints`). Default `true`. */
  readonly enforceChecks?: boolean;
}

/** Summary returned by `Connection.insert()` (decisions 0238, 0250). */
export interface InsertResult {
  readonly table: string;
  readonly rowsWritten: bigint;
  readonly bytesSent: bigint;
  readonly batches: number;
  readonly format: "arrow" | "json";
  readonly queryIds: readonly string[];
  readonly queryId?: string;
  readonly rowsSkipped?: bigint;
  readonly rowsQuarantined?: bigint;
  readonly quarantined?: readonly QuarantinedRow[];
  readonly errors?: readonly InsertCellError[];
}

/** Explicit parameterized SQL statement accepted by `Connection.exec()` (decision 0238). */
export interface ExecStatement {
  readonly sql: string;
  readonly params?: Readonly<Record<string, BindValue>>;
}

/** Summary returned by `Connection.exec()` (decision 0238). */
export interface ExecResult {
  readonly queryId: string;
  readonly rowsWritten: bigint;
  readonly bytesWritten: bigint;
  readonly elapsedMs: number;
  readonly invalidatedTables: readonly string[];
}

/** ClickHouse column default expression kind (ADR 0239, 0243). */
export type ColumnDefaultKind = "DEFAULT" | "MATERIALIZED" | "ALIAS";

/** Default metadata map passed to `defineTable({ columns, defaults })` (ADR 0243). */
export type TableDefaultsSpec<S extends SchemaSpec = SchemaSpec> =
  Readonly<Partial<Record<keyof S & string, string | { readonly kind: ColumnDefaultKind; readonly expression: string } | ColumnDefaultKind>>>;

type ColDefaultFromMap<K, D> =
  K extends keyof D
    ? D[K] extends string
      ? "DEFAULT"
      : D[K] extends { readonly kind: infer Kind extends ColumnDefaultKind }
        ? Kind
        : D[K] extends ColumnDefaultKind
          ? D[K]
          : undefined
    : undefined;

type EffectiveDefaultKind<C, K, D> =
  [ColDefaultFromMap<K, D>] extends [undefined]
    ? (C extends { readonly defaultKind: infer DK extends ColumnDefaultKind } ? DK : undefined)
    : ColDefaultFromMap<K, D>;

type IsExcludedInsertCol<C, K, D> =
  [EffectiveDefaultKind<C, K, D>] extends ["MATERIALIZED" | "ALIAS"] ? true : false;

type IsOptionalInsertCol<C extends ColType, K, D> =
  IsExcludedInsertCol<C, K, D> extends true
    ? false
    : C["nullable"] extends true
      ? true
      : [EffectiveDefaultKind<C, K, D>] extends ["DEFAULT"]
        ? true
        : false;

/** JSON-safe ClickHouse wire scalar matching JSONEachRow / `toSerializableRows({ bigintAsString: "always" })` (ADR 0243). */
export type WireJs<T extends ValidType> =
  [T] extends [TAny] ? unknown :
  T extends TBool ? boolean :
  T extends TInt<infer W, boolean> ? (W extends 8 | 16 | 32 ? number : string) :
  T extends TFloat ? number :
  T extends TDecimal ? string :
  T extends TStr<infer H, string> ? Suggest<H> :
  T extends TEnum<infer L> ? L :
  T extends TDate ? string :
  T extends TTime ? string :
  T extends TUuid | TIp ? string :
  T extends TArray<infer E, infer EN> ? readonly WireOf<ColType<E, EN>>[] :
  T extends TMap<ValidType, infer MV, infer MVN> ? Readonly<Record<string, WireOf<ColType<MV, MVN>>>> :
  T extends TJson ? Record<string, unknown> :
  T extends TTuple<infer Items, infer Fields>
    ? (Record<string, ColType> extends Fields
        ? (readonly ColType[] extends Items
            ? readonly unknown[]
            : { readonly [K in keyof Items]: Items[K] extends ColType<infer E, infer EN> ? WireJs<E> | (EN extends true ? null : never) : unknown })
        : { readonly [K in keyof Fields]: Fields[K] extends ColType<infer E, infer EN> ? WireJs<E> | (EN extends true ? null : never) : unknown })
    :
  T extends TOpaque ? unknown :
  unknown;

/** Wire representation of a single column type (ADR 0243). */
export type WireOf<C extends ColType> = WireJs<C["dtype"]> | (C["nullable"] extends true ? null : never);

/** Wire row shape for a typed schema `S` (ADR 0243). */
export type WireRowOf<S extends Schema> = {
  readonly [K in keyof S]: WireOf<S[K]>;
};

/** Row object shape accepted by `Connection.insert()` for a typed schema `S`, honoring optional column default metadata `D` or per-column `defaultKind` (decisions 0238, 0243). */
export type InsertRowOf<S extends Schema, D = {}> =
  string extends keyof S
    ? Readonly<Record<string, unknown>>
    : { readonly [K in keyof S as IsExcludedInsertCol<S[K], K, D> extends true ? never : IsOptionalInsertCol<S[K], K, D> extends true ? never : K]: JsOf<S[K]> } &
      { readonly [K in keyof S as IsExcludedInsertCol<S[K], K, D> extends true ? never : IsOptionalInsertCol<S[K], K, D> extends true ? K : never]?: JsOf<S[K]> | undefined };

/** Payload accepted by `Connection.insert()` (decision 0238). */
export type InsertData<S extends Schema = DynamicSchema> =
  | Table<S>
  | AnyTable
  | readonly InsertRowOf<S>[]
  | AsyncIterable<Table<S> | AnyTable | readonly InsertRowOf<S>[] | Uint8Array>
  | Uint8Array;

type SchemaOfCatalogTable<C extends CatalogTypes, D extends string, T extends string> =
  string extends keyof C
    ? DynamicSchema
    : D extends keyof C
      ? T extends keyof C[D]
        ? C[D][T]
        : DynamicSchema
      : DynamicSchema;

type SchemaOfQualified<C extends CatalogTypes, Q extends string> =
  Q extends `${infer D}.${infer T}` ? SchemaOfCatalogTable<C, D, T> : DynamicSchema;

export interface Connection<C extends CatalogTypes = DynamicCatalog, Sem = SemanticCatalogTypes> extends Catalog<C, Sem> {
  /** Default database configured for this connection (e.g. via `connect({ database })` or `connectLocal()`), or `undefined` when unset (decision 0225). */
  readonly database?: string;
  readonly capabilities: Capabilities;
  /** Runtime cache statistics, selective invalidation, and clear control (decision 0174). */
  readonly cache: CacheHandle;
  /** Look up a table by `"database.table"`, `(database, table)`, or an unqualified `"table"` name resolved against `this.database` when configured (decisions 0191, 0225). */
  table<const Q extends QualifiedTableName>(qualified: Q): LookupQualifiedTable<C, Q, Sem>;
  table<const D extends string, const Tbl extends string>(database: D, table: Tbl): LookupCatalogTable<C, D, Tbl, Sem>;
  table(table: string): TableHandle;
  /**
   * The same frame bound to this connection, for a frame built offline with
   * `tableRef` or `catalog`. Its bindings and options are kept (§4.1).
   */
  attach<S extends Schema, GK extends string = any, EK extends string = string>(frame: Frame<S, GK, EK>): Frame<S, GK, EK>;
  /** A parameterized view. These have no schema in `system.columns`, so they are declared (§4). */
  view<S extends Schema = DynamicSchema>(
    name: string,
    args: { readonly [param: string]: number | bigint | string | boolean | Date | DateValue | InstantValue | DecimalValue | null | RowValue },
  ): Frame<S>;
  /** A whole statement as a frame source. Opaque (§5.5). */
  query<S extends Schema = DynamicSchema>(statement: RawFragment): Frame<S>;
  /** A small client-side table, bound as parameters; cell values are checked against `columns`, or basic types are inferred when `columns` is omitted (decision 0186). */
  inline<Spec extends SchemaSpec>(
    rows: readonly InlineRowOf<Spec>[],
    columns: Spec,
  ): Frame<SchemaOfSpec<Spec>>;
  inline<Row extends object>(
    rows: readonly Row[],
  ): Frame<InferredInlineSchema<Row>>;
  /**
   * Insert typed rows, a `Table`, an `AsyncIterable` of batches, or raw `ArrowStream` bytes
   * into a ClickHouse table (no auto-retry; validates schema/`Enum` domains; invalidates table cache tags; decision 0238).
   */
  insert<S extends Schema>(
    table: Frame<S>,
    data: InsertData<S>,
    options?: InsertOptions,
  ): Promise<InsertResult>;
  insert<const Q extends QualifiedTableName>(
    table: Q,
    data: InsertData<SchemaOfQualified<C, Q>>,
    options?: InsertOptions,
  ): Promise<InsertResult>;
  insert<const D extends string, const Tbl extends string>(
    table: readonly [D, Tbl],
    data: InsertData<SchemaOfCatalogTable<C, D, Tbl>>,
    options?: InsertOptions,
  ): Promise<InsertResult>;
  insert(
    table: TableName | TableInfo | string,
    data: InsertData<DynamicSchema>,
    options?: InsertOptions,
  ): Promise<InsertResult>;
  /**
   * Execute a compiled `frame.insertInto(target)` query or an explicit parameterized `{ sql, params }`
   * DDL/DML statement (no auto-retry; invalidates target cache tags on `CompiledQuery`; decision 0238).
   */
  exec(statement: CompiledQuery | ExecStatement, options?: WriteOptions): Promise<ExecResult>;
  /**
   * Reads the dimension columns of the named tables, one bounded request per
   * table, and returns a connection whose catalog includes what it found
   * (§4.5). The original is unchanged, so namespaces stay frozen (L2).
   */
  observe(
    tables: readonly TableName[],
    options?: ExecOptions & { readonly columns?: readonly string[] },
  ): Promise<Connection<C, Sem>>;
  /**
   * Returns a scoped connection with `plugin` appended to the execution/insert lifecycle chain,
   * sharing the underlying transport, cache, scheduler, and snapshot without mutating this connection (L2, ADR 0250).
   */
  withPlugin(plugin: ConnectionPlugin): Connection<C, Sem>;
  /** Prints the capability table, the reason for each fallback, and the statement that would close it. */
  doctor(): DoctorReport;
  disconnect(): Promise<void>;
  /** Async disposal (`await using conn = await connect(...)`), delegating to `disconnect()` (decision 0186). */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Any connection, whatever its catalog types: what a console or a helper library accepts. */
export type AnyConnection = Connection<any, any>;

export declare function connect<C extends CatalogTypes = DynamicCatalog, Sem = SemanticCatalogTypes>(options: ConnectOptions): Promise<Connection<C, Sem>>;
export declare function connect<C extends CatalogTypes = DynamicCatalog, Sem = SemanticCatalogTypes>(url: string, options?: ConnectUrlOptions): Promise<Connection<C, Sem>>;

/**
 * Connect to ClickHouse reading `CHDF_URL` (required unless `options.url` is given),
 * `CHDF_USER`, `CHDF_PASSWORD`, `CHDF_KEY`, `CHDF_TOKEN`, `CHDF_DATABASE` (comma-separated for multiple databases),
 * and `CHDF_SNAPSHOT` (path to a committed `CatalogSnapshot` JSON file) from the runtime environment (L10, decisions 0186, 0217).
 */
export declare function connectFromEnv<C extends CatalogTypes = DynamicCatalog, Sem = SemanticCatalogTypes>(options?: ConnectFromEnvOptions): Promise<Connection<C, Sem>>;

/** Options accepted by `tableRef()` (decision 0191). */
export interface TableRefOptions<Col extends string = string> {
  /** Optional table-level roles applied immediately via `withRoles()`. */
  readonly roles?: ScopedRoles<Col>;
}

/**
 * An offline frame (L10). Accepts either `(database, table, columns?, options?)`
 * or single-string `"database.table"` shorthand (`tableRef("analytics.events", columns?, options?)`, decision 0191).
 * With a column spec, lowerings that depend on types work offline; inline `{ roles }`
 * applies `withRoles()` immediately. Without columns every column is `TAny`, and an
 * operation whose lowering needs a type is `E-TYPE` (§6.2). A terminal on it is
 * `E-OFFLINE` until it is attached with `chdf.attach(frame)` (§4.1).
 */
export declare function tableRef<
  Spec extends SchemaSpec,
  const R extends ScopedRoles<keyof Spec & string> & CheckScopedRoleKeys<R, keyof Spec & string>,
>(
  database: string,
  table: string,
  columns: Spec,
  options: { readonly roles: R },
): Frame<
  WithRoleHints<SchemaOfSpec<Spec>, R>,
  any,
  [ExtractRoleEntityKeys<SchemaOfSpec<Spec>, R>] extends [never] ? string : ExtractRoleEntityKeys<SchemaOfSpec<Spec>, R>
>;
export declare function tableRef<Spec extends SchemaSpec>(
  database: string,
  table: string,
  columns: Spec,
  options?: TableRefOptions<keyof Spec & string>,
): Frame<SchemaOfSpec<Spec>>;
export declare function tableRef<
  Spec extends SchemaSpec,
  const R extends ScopedRoles<keyof Spec & string> & CheckScopedRoleKeys<R, keyof Spec & string>,
>(
  qualified: QualifiedTableName,
  columns: Spec,
  options: { readonly roles: R },
): Frame<
  WithRoleHints<SchemaOfSpec<Spec>, R>,
  any,
  [ExtractRoleEntityKeys<SchemaOfSpec<Spec>, R>] extends [never] ? string : ExtractRoleEntityKeys<SchemaOfSpec<Spec>, R>
>;
export declare function tableRef<Spec extends SchemaSpec>(
  qualified: QualifiedTableName,
  columns: Spec,
  options?: TableRefOptions<keyof Spec & string>,
): Frame<SchemaOfSpec<Spec>>;
export declare function tableRef(
  database: string,
  table: string,
  options?: TableRefOptions<string>,
): Frame<DynamicSchema>;
export declare function tableRef(
  qualified: QualifiedTableName,
  options?: TableRefOptions<string>,
): Frame<DynamicSchema>;

// ============================================================================
// 11. Sealing
// ============================================================================

export type SealTarget = "endpoints" | "handlers" | "views" | "direct" | "mv" | "static";

interface SealedEntryBase {
  /**
   * SHA-256 over what the server runs: the compiled SQL, the parameter names,
   * types and flags, and the result-affecting settings. The query's identity:
   * routes and views are named by it, so a deploy only adds hashes. A catalog
   * change that alters the SQL or a parameter type gives a new hash (§12.2).
   */
  readonly hash: string;
  /** The plan the entry was compiled from, for logs and tooling. Not an address. */
  readonly planHash: string;
  /** The export's name in the source. An alias for `hash`, nothing more. */
  readonly alias: string;
  readonly compilerVersion: string;
  readonly parameters: readonly {
    readonly name: ParamName;
    /** Carries any closed domain: Enum labels are part of the type text. */
    readonly type: TypeText;
    readonly required: boolean;
    readonly many?: true;
    /**
     * The hash of the sealed `valueCounts` or `distinctValues` query that
     * lists this parameter's values, when the author sealed one. The values
     * themselves never enter a manifest.
     */
    readonly options?: string;
    /** True when this parameter is injected server-side by `createSealedHandler({ authorize })` and excluded from client binding (decision 0227). */
    readonly serverOnly?: true;
  }[];
  /** Names and types only: no comments, key flags or observed values. */
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly cacheTtlSeconds?: number;
  /**
   * For a sealed options query (`distinctValues` or `valueCounts` with `{ search: param(...) }`),
   * the parameter name that accepts the interactive typeahead search term (O-25, decision 0112).
   */
  readonly searchParam?: ParamName;
  /** Static governance provenance recorded at seal time: ledger, causality check, advisories, and active roles (§12.2, decision 0131). */
  readonly governance?: SealedGovernance;
  /** Names of output columns produced by approximate reductions; emitted only on `sealVersion: "1.1"` manifests when non-empty (decision 0195). */
  readonly approximate?: readonly string[];
}

/** Static governance audit summary embedded per query in `SealManifest` (§12.2, decision 0131). */
export interface SealedGovernance {
  readonly ledger: Ledger;
  readonly causal: {
    readonly ok: boolean;
    readonly violations: readonly CausalFinding[];
    readonly opaque: readonly NodePath[];
    readonly allowLookahead: readonly string[];
  };
  readonly advisories: readonly {
    readonly code: AdvisoryCode;
    readonly message: string;
  }[];
  readonly roles: Roles;
}

/** Shape-locked: the server holds the SQL and the client sends parameters. No SQL in the manifest. */
export interface SealedRouteEntry extends SealedEntryBase {
  readonly route: string;
}

/** Scope-locked only: the reader can still compose SQL over the views. */
export interface SealedViewEntry extends SealedEntryBase {
  readonly view: { readonly database: string; readonly name: string };
}

/** Development and intranet. The only target whose manifest carries SQL. */
export interface SealedDirectEntry extends SealedEntryBase {
  readonly sql: string;
  readonly settings: readonly (readonly [name: string, value: string])[];
}

/** Precomputed static bundle entry: zero server or DDL required at runtime (ADR 0249, 0262). */
export interface SealedStaticEntry extends SealedEntryBase {
  /** Relative artifact path inside the static bundle (e.g. `"data/<hash>.json"` or `"data/<hash>.arrow"`). */
  readonly artifact: string;
  readonly format: "json" | "arrow";
  readonly rowCount?: number;
  /** SHA-256 hex digest binding the precomputed dataset/artifact content into the signed manifest (ADR 0262). */
  readonly contentHash?: string;
}

/** Frozen v1.0 / v1.1 sealed query manifest (§12.2, §12.4, decisions 0142, 0195, 0249). */
export type SealManifest =
  | {
      readonly sealVersion: "1.0" | "1.1";
      readonly target: "endpoints";
      readonly queries: readonly SealedRouteEntry[];
      readonly generatedAt?: string;
      readonly migratedFrom?: "0.5";
    }
  | {
      readonly sealVersion: "1.0" | "1.1";
      readonly target: "handlers";
      readonly queries: readonly SealedRouteEntry[];
      readonly generatedAt?: string;
      readonly migratedFrom?: "0.5";
    }
  | {
      readonly sealVersion: "1.0" | "1.1";
      readonly target: "views";
      readonly queries: readonly SealedViewEntry[];
      readonly generatedAt?: string;
      readonly migratedFrom?: "0.5";
    }
  | {
      readonly sealVersion: "1.0" | "1.1";
      readonly target: "direct";
      readonly queries: readonly SealedDirectEntry[];
      readonly generatedAt?: string;
      readonly migratedFrom?: "0.5";
    }
  | {
      readonly sealVersion: "1.0" | "1.1";
      readonly target: "static";
      readonly queries: readonly SealedStaticEntry[];
      readonly generatedAt?: string;
      readonly migratedFrom?: "0.5";
    };

/** Legacy v0.5 sealed manifest accepted for backward-compatible migration by `migrateManifest()` / `verifyManifest()` (decision 0142). */
export type LegacySealManifest =
  | { readonly sealVersion: "0.5"; readonly target: "endpoints"; readonly queries: readonly SealedRouteEntry[]; readonly generatedAt?: string }
  | { readonly sealVersion: "0.5"; readonly target: "handlers"; readonly queries: readonly SealedRouteEntry[]; readonly generatedAt?: string }
  | { readonly sealVersion: "0.5"; readonly target: "views"; readonly queries: readonly SealedViewEntry[]; readonly generatedAt?: string }
  | { readonly sealVersion: "0.5"; readonly target: "direct"; readonly queries: readonly SealedDirectEntry[]; readonly generatedAt?: string };

/** Either a frozen v1.0 `SealManifest` or a legacy v0.5 manifest accepted on input and normalized to v1.0. */
export type SealManifestInput = SealManifest | LegacySealManifest;

/** Detached cryptographic signature authenticating a canonical `SealManifest` or `EndpointSpec[]` (§12.4, decision 0142). */
export interface ManifestSignature {
  readonly alg: "hmac-sha256" | "ed25519";
  /** Lowercase 64-char hex digest (`hmac-sha256`) or base64url-encoded 64-byte signature (`ed25519`). */
  readonly sig: string;
  readonly keyId?: string;
}

/** Optional detached HMAC-SHA256 verification parameters for `verifyManifest()` (§12.4, decision 0142). */
export interface VerifyManifestOptions {
  readonly signature?: ManifestSignature | string;
  readonly verifyKey?: string | Uint8Array;
  readonly keyId?: string;
}

/** Synchronous HMAC-SHA256 signing options for `signManifest()` (§12.4, decision 0142). */
export interface SignManifestOptions {
  readonly alg?: "hmac-sha256";
  readonly key: string | Uint8Array;
  readonly keyId?: string;
}

/** Synchronous HMAC-SHA256 verification options for `verifyManifestSignature()` (§12.4, decision 0142). */
export interface VerifyManifestSignatureOptions {
  readonly key: string | Uint8Array;
  readonly keyId?: string;
}

/** Async WebCrypto Ed25519 or HMAC-SHA256 signing options for `signManifestAsync()` (§12.4, decision 0142). */
export type SignManifestAsyncOptions =
  | { readonly alg: "ed25519"; readonly privateKey: CryptoKey; readonly keyId?: string }
  | { readonly alg?: "hmac-sha256"; readonly key: string | Uint8Array; readonly keyId?: string };

/** Async WebCrypto Ed25519 or HMAC-SHA256 verification options for `verifyManifestSignatureAsync()` (§12.4, decision 0142). */
export type VerifyManifestSignatureAsyncOptions =
  | { readonly publicKey: CryptoKey | string | Uint8Array; readonly keyId?: string }
  | { readonly key: string | Uint8Array; readonly keyId?: string };

/**
 * Names, per sealed query and parameter, the exported frame (or catalog factory)
 * that lists the parameter's values: a `valueCounts` or count-free `distinctValues`
 * frame with a limit. `chdf seal` reads it beside the exported frames. A value list
 * discloses data, so nothing is sealed for a parameter not named here (§12.2, O-25).
 */
export type ParameterOptions = {
  readonly [query: string]: { readonly [parameter: string]: SealableQuery };
};

/** Server-side route specification emitted in `endpoints.json` by `chdf seal --target endpoints` (§12.2, decision 0135). */
export interface EndpointSpec {
  readonly schemaVersion?: "1.0";
  /** Present when migrated from a legacy `"0.5"` specification by `createSealedHandler()` (§12.4, decision 0170). */
  readonly migratedFrom?: "0.5";
  readonly hash: string;
  readonly alias: string;
  readonly route: string;
  readonly format: "RowBinaryWithNamesAndTypes" | "ArrowStream";
  readonly sql: string;
  readonly parameters: readonly {
    readonly name: ParamName;
    readonly type: TypeText;
    readonly required: boolean;
    readonly many?: true;
    readonly options?: string;
    readonly serverOnly?: true;
  }[];
  readonly settings: readonly (readonly [name: string, value: string])[];
  readonly cacheTtlSeconds?: number;
}

/** Legacy v0.5 route specification accepted and migrated to `"1.0"` by `createSealedHandler()` (§12.4, decision 0170). */
export interface LegacyEndpointSpec extends Omit<EndpointSpec, "schemaVersion" | "migratedFrom"> {
  readonly schemaVersion: "0.5";
}

/** Either a frozen v1.0 `EndpointSpec` or a legacy v0.5 specification accepted on input. */
export type EndpointSpecInput = EndpointSpec | LegacyEndpointSpec;

/** Built-in CORS policy options for `createSealedHandler()` (`chdf/sealed`, decision 0170). */
export interface CorsOptions {
  /** Allowed origins: `"*"` (default unless `credentials: true`), an exact origin, an explicit list, or a per-request predicate returning `true`, `false`, or the allowed origin string. */
  readonly origin?:
    | string
    | readonly string[]
    | ((origin: string, request: Request) => boolean | string | null | undefined);
  /** Emit `Access-Control-Allow-Credentials: true`. Rejects wildcard `origin: "*"` with `E-TYPE`. */
  readonly credentials?: boolean;
  /** Allowed preflight HTTP methods (`Access-Control-Allow-Methods`). Default `["GET", "POST", "OPTIONS"]`. */
  readonly allowMethods?: readonly string[];
  /** Allowed preflight request headers (`Access-Control-Allow-Headers`). */
  readonly allowHeaders?: readonly string[];
  /** Additional response headers exposed via `Access-Control-Expose-Headers`. */
  readonly exposeHeaders?: readonly string[];
  /** Preflight `Access-Control-Max-Age` in seconds. Default `86400`. */
  readonly maxAge?: number;
}

/** Per-target compilation result emitted inside `SealOutput.outputs` when sealing multiple targets (§12.2, decision 0170). */
export interface SealTargetOutput {
  readonly manifest: SealManifest;
  readonly serverArtifact: string;
  readonly warnings: readonly string[];
  readonly artifacts?: Readonly<Record<string, string>>;
  /** Parsed, frozen `EndpointSpec[]` emitted when sealing the `"endpoints"` target (decision 0185). */
  readonly endpoints?: readonly EndpointSpec[];
  readonly governance?: Readonly<Record<string, SealedGovernance>>;
  readonly signature?: ManifestSignature;
  /** Detached HMAC-SHA256 signature over `endpoints` (`chdf-endpoints-v1`) emitted when `"endpoints"` is sealed with `signKey` (sibling `endpoints.sig`, decision 0208). */
  readonly endpointsSignature?: ManifestSignature;
  /** Exports skipped as ineligible for this target during multi-target sealing (e.g. non-MV exports skipped by `"mv"` alongside `"endpoints"`; decision 0227). */
  readonly skipped?: readonly { readonly alias: string; readonly reason: string }[];
  /** Self-contained static bundle descriptor emitted when sealing `target: "static"` (ADR 0249). */
  readonly staticBundle?: StaticSealBundle;
}

/** What `chdf seal` writes. The runtime never applies `serverArtifact`; an administrator does. */
export interface SealOutput {
  readonly manifest: SealManifest;
  /** DDL, endpoint specifications or handler configuration, for the chosen target. */
  readonly serverArtifact: string;
  /** For example: `direct` on a public origin, or a missing server prerequisite. */
  readonly warnings: readonly string[];
  /** Additional build-time artifact files emitted by multi-file targets such as `target: "mv"` (`mv.sql`, `mv-reads.sql`, `mv-catalog.json`, decision 0143). */
  readonly artifacts?: Readonly<Record<string, string>>;
  /** Parsed, frozen `EndpointSpec[]` emitted when `"endpoints"` is sealed (single-target or multi-target, decision 0185). */
  readonly endpoints?: readonly EndpointSpec[];
  /** Per-alias governance audit map emitted when `stripGovernance: true` (sibling `governance.json`, decision 0135). */
  readonly governance?: Readonly<Record<string, SealedGovernance>>;
  /** Detached HMAC-SHA256 or Ed25519 signature emitted when a signing key is provided (sibling `manifest.sig`, decisions 0142, 0170). */
  readonly signature?: ManifestSignature;
  /** Detached HMAC-SHA256 signature over `endpoints` (`chdf-endpoints-v1`) emitted when `"endpoints"` is sealed with `signKey` (sibling `endpoints.sig`, decision 0208). */
  readonly endpointsSignature?: ManifestSignature;
  /** Self-contained static bundle descriptor emitted when `"static"` is sealed (ADR 0249). */
  readonly staticBundle?: StaticSealBundle;
  /** Per-target outputs when sealing multiple targets (`SealOptions.targets` or array `target`, decision 0170). */
  readonly outputs?: Partial<Record<SealTarget, SealTargetOutput>>;
}

/** Precomputed dataset payload stored inside a `StaticSealBundle` (zero server or DDL required, ADR 0249). */
export type StaticSealedDataset =
  | {
      readonly format: "json";
      readonly rows: readonly Readonly<Record<string, unknown>>[];
      readonly variants?: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
    }
  | {
      readonly format: "arrow";
      readonly encoding: "base64";
      readonly data: string;
      readonly variants?: Readonly<Record<string, string>>;
    };

/** Verified static bundle produced by `seal(..., { target: "static" })` and consumed by `createStaticSealedClient()` (ADR 0249). */
export interface StaticSealBundle {
  readonly bundleVersion: "1.0";
  readonly manifest: Extract<SealManifest, { readonly target: "static" }>;
  /** Keyed by query SHA-256 hash (`entry.hash`). May omit entries fetched lazily via `baseUrl`. */
  readonly datasets: Readonly<Record<string, StaticSealedDataset>>;
  /** Deterministic SHA-256 digest over canonical `{ manifest, datasets }`. */
  readonly bundleHash: string;
  readonly signature?: ManifestSignature;
  readonly generatedAt?: string;
  readonly receipt?: unknown;
}

/** Options for `createStaticSealedClient()` in `@chdf/chdf/sealed` (compiler-free, Arrow-free, Node-free; ADR 0249). */
export interface StaticSealedClientOptions {
  /** Base URL used to lazily fetch missing static dataset artifacts (e.g. `"https://cdn.example/sealed"`). */
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signature?: ManifestSignature | string;
  readonly verifyKey?: string | Uint8Array;
  readonly publicKey?: CryptoKey | string | Uint8Array;
  readonly keyId?: string;
  readonly cache?: boolean | { readonly maxEntries?: number; readonly maxBytes?: number; readonly identity?: string };
}

export type SealedEntry = SealedRouteEntry | SealedViewEntry | SealedDirectEntry | SealedStaticEntry;

export interface EndpointTransportOptions {
  readonly manifest: SealManifestInput;
  readonly url: string;
  readonly auth?: Auth;
  readonly fetch?: typeof globalThis.fetch;
  /** Maximum idle gap between response body chunks before failing with `E-STREAM-TRUNCATED` (§9.4, decision 0185). Default `"30s"`. */
  readonly idleTimeout?: FixedDurationInput;
  /** @deprecated Use `idleTimeout` (`FixedDurationInput`, e.g. `"30s"`) instead (decision 0185). */
  readonly idleTimeoutMs?: number;
  /** Per-attempt timeout before HTTP response headers arrive (§9.4, decision 0134). */
  readonly headerTimeout?: FixedDurationInput;
  /** Total wall-clock timeout across retries and body transfer (§9.4, decision 0134). */
  readonly timeout?: FixedDurationInput;
  /** Automatic bounded retry on transient network / 429 / 502 / 503 / 504 errors. Default `true`; pass `false` to disable. */
  readonly retry?: boolean | RetryOptions;
  /** Extra HTTP headers merged underneath auth/content-type headers (decision 0134). */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Send `wait_end_of_query=1` on `views` and `direct` targets. Default `false` so ClickHouse Cloud
   * and `readonly=1` profiles never fail with `Code: 164 (READONLY)` (decision 0135).
   */
  readonly waitEndOfQuery?: boolean;
  /**
   * Negotiate `ArrowStream` when `@chdf/chdf/arrow` is registered (`getArrowCodec()`).
   * Default `true` (falls back to `RowBinaryWithNamesAndTypes` when Arrow is not imported).
   */
  readonly arrow?: boolean;
  /** Optional detached signature checked against `verifyKey` or `publicKey` (§12.4, decisions 0142, 0170). */
  readonly signature?: ManifestSignature | string;
  /** Shared HMAC-SHA256 key authenticating `manifest` against `signature` (§12.4, decision 0142). */
  readonly verifyKey?: string | Uint8Array;
  /** Optional Ed25519 public key authenticating `manifest` against `signature` (checked lazily before first query, §12.4, decision 0170). */
  readonly publicKey?: CryptoKey | string | Uint8Array;
  /** Optional expected `keyId` when verifying `signature` (§12.4, decision 0142). */
  readonly keyId?: string;
  /** Transmit `param_*` values in a `multipart/form-data` body instead of URL query strings (§12.6, decision 0147). */
  readonly paramsInBody?: boolean;
  /** HTTP method for `"endpoints"` / `"handlers"` routes: `"POST"` (default), `"GET"`, or `"auto"` (`GET` when `!paramsInBody` and URL `<= 1800` bytes, §12.2, decision 0170). */
  readonly method?: "POST" | "GET" | "auto";
}

export interface SealedClientOptions {
  readonly transport?: Transport;
  readonly url?: string;
  readonly auth?: Auth;
  readonly fetch?: typeof globalThis.fetch;
  /** Maximum idle gap between response body chunks before failing with `E-STREAM-TRUNCATED` (§9.4, decision 0185). Default `"30s"`. */
  readonly idleTimeout?: FixedDurationInput;
  /** @deprecated Use `idleTimeout` (`FixedDurationInput`, e.g. `"30s"`) instead (decision 0185). */
  readonly idleTimeoutMs?: number;
  readonly headerTimeout?: FixedDurationInput;
  readonly timeout?: FixedDurationInput;
  readonly retry?: boolean | RetryOptions;
  readonly headers?: Readonly<Record<string, string>>;
  readonly waitEndOfQuery?: boolean;
  readonly arrow?: boolean;
  /** Bounded in-memory cache for entries carrying `cacheTtlSeconds > 0`. Default `true`; pass `false` to disable (decision 0135). */
  readonly cache?: boolean | { readonly maxEntries?: number; readonly maxBytes?: number; readonly identity?: string };
  /** Optional detached signature checked against `verifyKey` or `publicKey` (§12.4, decisions 0142, 0170). */
  readonly signature?: ManifestSignature | string;
  /** Shared HMAC-SHA256 key authenticating `manifest` against `signature` (§12.4, decision 0142). */
  readonly verifyKey?: string | Uint8Array;
  /** Optional Ed25519 public key authenticating `manifest` against `signature` (checked lazily before first query, §12.4, decision 0170). */
  readonly publicKey?: CryptoKey | string | Uint8Array;
  /** Optional expected `keyId` when verifying `signature` (§12.4, decision 0142). */
  readonly keyId?: string;
  /** Transmit `param_*` values in a `multipart/form-data` body instead of URL query strings (§12.6, decision 0147). */
  readonly paramsInBody?: boolean;
  /** HTTP method for `"endpoints"` / `"handlers"` routes: `"POST"` (default), `"GET"`, or `"auto"` (`GET` when `!paramsInBody` and URL `<= 1800` bytes, §12.2, decision 0170). */
  readonly method?: "POST" | "GET" | "auto";
  /**
   * Assert that the server login's overflow modes (`result_overflow_mode`, `read_overflow_mode`,
   * `timeout_overflow_mode`) are configured to `'throw'`. When omitted or `false`, `run()` and
   * `stream()` report `meta.complete: "unknown"` (`incomplete: { reason: "unverified" }`) per L6
   * because the sealed client cannot observe server overflow settings directly (decision 0195).
   */
  readonly assumeThrowOverflow?: boolean;
}

/** Structured audit event emitted by `createSealedHandler()` request/response/error hooks (§12.2, decision 0147). */
export interface SealedHandlerAuditEvent {
  readonly endpoint: string;
  readonly hash: string;
  readonly serverQueryId?: string;
  readonly method: string;
  readonly status?: number;
  readonly durationMs: number;
  readonly bytes?: number;
  readonly error?: unknown;
}

/** Structured authorization result from `createSealedHandler({ authorize })` injecting server-bound params and optional HTTP cache controls (decision 0227). */
export interface SealedAuthorizeResult {
  readonly params?: Readonly<Record<string, BindValue>>;
  /** Additional request header names merged into the HTTP `Vary` response header (e.g. `["X-API-Key"]`) when `authorize()` inspects custom auth headers. */
  readonly vary?: readonly string[];
  /** Override HTTP cacheability for this authorized response (`"no-store"` disables caching even when `cacheableGet` or `cache` is enabled). */
  readonly cache?: "private" | "no-store";
}

/** Options for the zero-dependency Web-Fetch server gateway `createSealedHandler()` (`chdf/sealed`, decision 0135). */
export interface SealedHandlerOptions {
  readonly url: string;
  readonly auth?: Auth;
  readonly basePath?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly waitEndOfQuery?: boolean;
  /**
   * Adapt handler-injected ClickHouse settings (`cancel_http_readonly_queries_on_client_close`,
   * `log_comment`) for strict `readonly = 1` / ClickHouse Cloud profiles (decision 0165).
   * - `true`: omit unchangeable handler settings from the first upstream request (zero retry overhead).
   * - `false`: strictly send handler settings without `Code: 164` fallback.
   * - omitted (`undefined`): attempt handler settings and automatically cache/retry without rejected
   *   settings if ClickHouse responds with `Code: 164 (READONLY)`.
   */
  readonly readonlyProfile?: boolean;
  readonly arrow?: boolean;
  /**
   * Optional request authorization / tenant-binding callback run before parameter parsing or
   * contacting ClickHouse. Returning a `Response` short-circuits the request; returning a flat
   * parameter map or `SealedAuthorizeResult` (`{ params?, vary?, cache? }`) injects non-spoofable
   * server parameters (required for `serverOnly` endpoint parameters); throwing or rejecting
   * invokes `onError` and returns a sanitized JSON error response (`500`, or `401`/`403` when the
   * thrown error carries an explicit safe `httpStatus`/`status`) without leaking error details (decisions 0165, 0227).
   */
  readonly authorize?: (
    request: Request,
    endpoint: EndpointSpec,
  ) =>
    | Promise<Readonly<Record<string, BindValue>> | SealedAuthorizeResult | Response | void>
    | Readonly<Record<string, BindValue>>
    | SealedAuthorizeResult
    | Response
    | void;
  /** Maximum POST request body size in bytes before returning HTTP 413 (`E-BUDGET`). Default `1_048_576` (1 MiB; decision 0141). */
  readonly maxBodyBytes?: number;
  /** Maximum buffered upstream response size in bytes for `cacheableGet: true | "buffer"` before aborting with HTTP 413 (`E-BUDGET`). Default `16_777_216` (16 MiB; decision 0208). */
  readonly maxResponseBytes?: number;
  /** Forward raw upstream ClickHouse error bodies and fetch errors (default `false`, returning sanitized JSON errors; decision 0141). */
  readonly exposeUpstreamErrors?: boolean;
  /** Optional detached signature checked against `endpoints` using `verifyKey` or `publicKey` (§12.4, decisions 0142, 0170). */
  readonly signature?: ManifestSignature | string;
  /** Shared HMAC-SHA256 key authenticating `endpoints` against `signature` (§12.4, decision 0142). */
  readonly verifyKey?: string | Uint8Array;
  /** Optional Ed25519 public key authenticating `endpoints` against `signature` (checked lazily before the first request, §12.4, decision 0170). */
  readonly publicKey?: CryptoKey | string | Uint8Array;
  /** Optional expected `keyId` when verifying `signature` (§12.4, decision 0142). */
  readonly keyId?: string;
  /** Total upstream execution deadline before aborting with HTTP 504 (`E-TIMEOUT`, decision 0185). */
  readonly timeout?: FixedDurationInput;
  /** Maximum time waiting for upstream ClickHouse response headers before HTTP 504 (`E-TIMEOUT`, decision 0185). */
  readonly headerTimeout?: FixedDurationInput;
  /** Maximum idle gap between upstream response body chunks (decision 0185). */
  readonly idleTimeout?: FixedDurationInput;
  /** @deprecated Use `timeout` (`FixedDurationInput`, e.g. `"10s"`) instead (decisions 0147, 0185). */
  readonly timeoutMs?: number;
  /** @deprecated Use `headerTimeout` (`FixedDurationInput`, e.g. `"3s"`) instead (decisions 0147, 0185). */
  readonly headerTimeoutMs?: number;
  /** @deprecated Use `idleTimeout` (`FixedDurationInput`, e.g. `"15s"`) instead (decisions 0147, 0185). */
  readonly idleTimeoutMs?: number;
  /**
   * Structured `log_comment` attribution JSON (`{"chdf":"sealed","queryId":...,"endpoint":...,"hash":...}`)
   * attached to upstream ClickHouse executions by default (decisions 0147, 0248).
   * - `true` or omitted: emit default structured JSON attribution (preserving any user `endpoint.settings.log_comment`).
   * - `false`: opt out of handler-injected `log_comment`.
   * - string or function: merge custom non-secret attribution text or fields into the structured JSON payload.
   */
  readonly logComment?:
    | boolean
    | string
    | ((
        request: Request,
        endpoint: EndpointSpec,
        serverParams?: Readonly<Record<string, BindValue>>,
      ) => string | Readonly<Record<string, unknown>> | undefined);
  /** Audit callback invoked when an authenticated sealed route begins processing (decision 0147). Exceptions are ignored. */
  readonly onRequest?: (event: SealedHandlerAuditEvent) => void;
  /** Audit callback invoked when a response finishes streaming to the client (decision 0147). Exceptions are ignored. */
  readonly onResponse?: (event: SealedHandlerAuditEvent) => void;
  /** Audit callback invoked on authorization failure, upstream timeout, network error, upstream failure, or aborted stream (decision 0147, 0165). Exceptions are ignored. */
  readonly onError?: (event: SealedHandlerAuditEvent) => void;
  /** Built-in CORS policy handling `OPTIONS` preflight, origin matching, `Vary: Origin`, and exposed headers across success and error responses (decision 0170). */
  readonly cors?: boolean | CorsOptions;
  /** Cache-Control strategy for `GET` endpoints with `cacheTtlSeconds > 0`: `"buffer"`/`true` buffers upstream bodies safely under `readonly = 1`, `"wait"` enables `wait_end_of_query=1`, `false` forces `no-store` (decision 0170). */
  readonly cacheableGet?: boolean | "buffer" | "wait";
  /** Optional bounded in-handler LRU response cache for cacheable `GET` endpoints, keyed strictly by endpoint hash, negotiated format, and all bound parameters including `authorize()` server-injected params (default `false`; decision 0227). */
  readonly cache?: boolean | { readonly maxEntries?: number; readonly maxBytes?: number };
}

/** Parameterized typed options lookup shape inside a generated sealed manifest type (§12.2, decision 0170). */
export type SealedOptionSpec = {
  readonly params: Readonly<Record<string, BindValue>>;
  readonly row: Schema;
};

/** Parameterized typed query entry inside a generated sealed manifest type (§12.2, decision 0170). */
export type SealedQuerySpec = {
  readonly params: Readonly<Record<string, BindValue>>;
  readonly row: Schema;
  readonly options?: Readonly<Record<string, SealedOptionSpec>>;
};

/** Map from sealed query alias to parameter, row, and options contracts for `createSealedClient<M>()` (§12.2, decision 0170). */
export type SealedQueriesMap = {
  readonly [alias: string]: SealedQuerySpec;
};

type InferSealedQueryEntry<V> =
  V extends SealedQuerySpec
    ? V
    : V extends Frame<infer S, any, any>
      ? { readonly params: Readonly<Record<string, BindValue>>; readonly row: 0 extends 1 & S ? DynamicSchema : S }
      : V extends (...args: any[]) => Frame<infer S, any, any>
        ? { readonly params: Readonly<Record<string, BindValue>>; readonly row: 0 extends 1 & S ? DynamicSchema : S }
        : V extends {
              readonly query: Frame<infer S, any, any> | ((...args: any[]) => Frame<infer S, any, any>);
              readonly params: infer P extends Readonly<Record<string, BindValue>>;
            }
          ? { readonly params: P; readonly row: 0 extends 1 & S ? DynamicSchema : S }
          : { readonly params: Readonly<Record<string, BindValue>>; readonly row: DynamicSchema };

/** Zero-codegen monorepo helper mapping a record of `Frame`, `SealableQuery` factory functions, or `SealedQuerySpec` entries into a `SealedQueriesMap` (ADR 0243). */
export type InferSealedQueries<Q extends Readonly<Record<string, unknown>>> = {
  readonly [K in keyof Q & string]: InferSealedQueryEntry<Q[K]>;
};

/** Untyped fallback manifest shape preserving dynamic `SealedClient` compatibility when no manifest type argument is supplied. */
export type DynamicSealedQueries = {
  readonly [alias: string]: {
    readonly params: Readonly<Record<string, BindValue>>;
    readonly row: DynamicSchema;
    readonly options: Readonly<Record<string, { readonly params: Readonly<Record<string, BindValue>>; readonly row: DynamicSchema }>>;
  };
};

/** Query aliases in `M` whose parameter object has no required properties. */
export type SealedOptionalAliases<M extends SealedQueriesMap> = {
  [K in keyof M & string]: {} extends M[K]["params"] ? K : never;
}[keyof M & string];

type SealedQueriesWithOptions<M extends SealedQueriesMap> = {
  [K in keyof M & string]: M[K]["options"] extends Readonly<Record<string, SealedOptionSpec>>
    ? (keyof M[K]["options"] & string extends never ? never : K)
    : never;
}[keyof M & string];

type SealedOptionsOf<Q extends SealedQuerySpec> = NonNullable<Q["options"]>;

type SealedOptionalOptionKeys<Q extends SealedQuerySpec> = {
  [P in keyof SealedOptionsOf<Q> & string]: {} extends SealedOptionsOf<Q>[P]["params"] ? P : never;
}[keyof SealedOptionsOf<Q> & string];

type SealedOptionParams<Q extends SealedQuerySpec, P extends string> =
  P extends keyof SealedOptionsOf<Q>
    ? SealedOptionsOf<Q>[P] extends SealedOptionSpec
      ? SealedOptionsOf<Q>[P]["params"]
      : Readonly<Record<string, BindValue>>
    : Readonly<Record<string, BindValue>>;

type SealedOptionRow<Q extends SealedQuerySpec, P extends string> =
  P extends keyof SealedOptionsOf<Q>
    ? SealedOptionsOf<Q>[P] extends SealedOptionSpec
      ? SealedOptionsOf<Q>[P]["row"]
      : DynamicSchema
    : DynamicSchema;

/** Compiler-free runtime client over a verified `SealManifest` (`chdf/sealed`, decisions 0083, 0170, 0185, 0243). */
export interface SealedClient<M extends SealedQueriesMap = DynamicSealedQueries> {
  readonly manifest: SealManifest;
  readonly queries: Readonly<Record<string, SealedEntry>>;
  /** Runtime cache statistics, selective invalidation, and clear control (decision 0174). */
  readonly cache: CacheHandle;
  call<K extends SealedOptionalAliases<M>>(aliasOrHash: K, params?: M[K]["params"]): SealedCall;
  call<K extends keyof M & string>(aliasOrHash: K, params: M[K]["params"]): SealedCall;
  run<K extends SealedOptionalAliases<M>>(aliasOrHash: K, params?: M[K]["params"], options?: ExecOptions): Promise<Table<M[K]["row"]>>;
  run<K extends keyof M & string>(aliasOrHash: K, params: M[K]["params"], options?: ExecOptions): Promise<Table<M[K]["row"]>>;
  /** Returns the single row; throws `ChdfError` (`E-LAW`) if the result has 0 rows or more than 1 row (decision 0185). */
  one<K extends SealedOptionalAliases<M>>(aliasOrHash: K, params?: M[K]["params"], options?: ExecOptions): Promise<RowJs<M[K]["row"]>>;
  one<K extends keyof M & string>(aliasOrHash: K, params: M[K]["params"], options?: ExecOptions): Promise<RowJs<M[K]["row"]>>;
  /** Returns the single row, or `undefined` if empty; throws `ChdfError` (`E-LAW`) if more than 1 row (decision 0185). */
  maybeOne<K extends SealedOptionalAliases<M>>(aliasOrHash: K, params?: M[K]["params"], options?: ExecOptions): Promise<RowJs<M[K]["row"]> | undefined>;
  maybeOne<K extends keyof M & string>(aliasOrHash: K, params: M[K]["params"], options?: ExecOptions): Promise<RowJs<M[K]["row"]> | undefined>;
  /** Returns the first value of one column, or `null` when empty (or throws `E-LAW` when `strict: true` and row count !== 1; decisions 0185, 0227). */
  scalar<K extends SealedOptionalAliases<M>, C extends keyof M[K]["row"] & string = keyof M[K]["row"] & string>(
    aliasOrHash: K,
    options: ExecOptions & { readonly column?: C; readonly strict: true },
  ): Promise<JsOf<M[K]["row"][C]>>;
  scalar<K extends SealedOptionalAliases<M>, C extends keyof M[K]["row"] & string = keyof M[K]["row"] & string>(
    aliasOrHash: K,
    options: ExecOptions & { readonly column?: C; readonly strict?: boolean },
  ): Promise<Js<M[K]["row"][C]["dtype"]> | null>;
  scalar<K extends SealedOptionalAliases<M>, C extends keyof M[K]["row"] & string>(
    aliasOrHash: K,
    column: C,
    options: ExecOptions & { readonly strict: true },
  ): Promise<JsOf<M[K]["row"][C]>>;
  scalar<K extends SealedOptionalAliases<M>, C extends keyof M[K]["row"] & string>(
    aliasOrHash: K,
    column: C,
    options?: ExecOptions & { readonly strict?: boolean },
  ): Promise<Js<M[K]["row"][C]["dtype"]> | null>;
  scalar<K extends SealedOptionalAliases<M>, C extends keyof M[K]["row"] & string = keyof M[K]["row"] & string>(
    aliasOrHash: K,
    params: M[K]["params"] | undefined,
    options: ExecOptions & { readonly column?: C; readonly strict: true },
  ): Promise<JsOf<M[K]["row"][C]>>;
  scalar<K extends SealedOptionalAliases<M>, C extends keyof M[K]["row"] & string = keyof M[K]["row"] & string>(
    aliasOrHash: K,
    params?: M[K]["params"],
    options?: ExecOptions & { readonly column?: C; readonly strict?: boolean },
  ): Promise<Js<M[K]["row"][C]["dtype"]> | null>;
  scalar<K extends keyof M & string, C extends keyof M[K]["row"] & string = keyof M[K]["row"] & string>(
    aliasOrHash: K,
    params: M[K]["params"],
    options: ExecOptions & { readonly column?: C; readonly strict: true },
  ): Promise<JsOf<M[K]["row"][C]>>;
  scalar<K extends keyof M & string, C extends keyof M[K]["row"] & string = keyof M[K]["row"] & string>(
    aliasOrHash: K,
    params: M[K]["params"],
    options?: ExecOptions & { readonly column?: C; readonly strict?: boolean },
  ): Promise<Js<M[K]["row"][C]["dtype"]> | null>;
  stream<K extends SealedOptionalAliases<M>>(aliasOrHash: K, params?: M[K]["params"], options?: ExecOptions): AsyncIterable<Table<M[K]["row"]>>;
  stream<K extends keyof M & string>(aliasOrHash: K, params: M[K]["params"], options?: ExecOptions): AsyncIterable<Table<M[K]["row"]>>;
  options<K extends SealedQueriesWithOptions<M>, P extends SealedOptionalOptionKeys<M[K]>>(
    aliasOrHash: K,
    paramName: P,
    params?: SealedOptionParams<M[K], P>,
    options?: ExecOptions,
  ): Promise<Table<SealedOptionRow<M[K], P>>>;
  options<K extends SealedQueriesWithOptions<M>, P extends keyof SealedOptionsOf<M[K]> & string>(
    aliasOrHash: K,
    paramName: P,
    params: SealedOptionParams<M[K], P>,
    options?: ExecOptions,
  ): Promise<Table<SealedOptionRow<M[K], P>>>;
  /** Zero-dependency Standard Schema v1.1 validator and JSON Schema converter for a sealed query's client parameters (L10, ADR 0243). */
  paramSchema<K extends keyof M & string>(aliasOrHash: K): ChdfStandardSchema<M[K]["params"], M[K]["params"]>;
  /** Async disposal (`await using client = createSealedClient(...)`), clearing cache and closing any closable transport (decision 0186). */
  [Symbol.asyncDispose](): Promise<void>;
}

export interface SealOptions {
  /** Single target or list of targets to compile together without clobbering manifests (`outputs` receives per-target outputs; decision 0170). */
  readonly target?: SealTarget | readonly SealTarget[];
  /** Multiple deployment targets to compile in one pass (alternative to `target: [...]`; decision 0170). */
  readonly targets?: readonly SealTarget[];
  readonly snapshot?: CatalogSnapshotInput;
  readonly catalog?: Catalog<any, any>;
  readonly parameterOptions?: ParameterOptions;
  /** Parameter names injected server-side by `createSealedHandler({ authorize })` on `"endpoints"` targets (`serverOnly: true`, excluded from client binding and `sealedTypesOf()`; decision 0227). */
  readonly serverParams?: readonly string[];
  readonly viewDatabase?: string;
  readonly viewDefiner?: string;
  readonly readerRole?: string;
  readonly allowRaw?: boolean;
  /** Opt-in to seal queries containing inline static object-storage credentials (dev-only; decision 0180). */
  readonly allowUnsafeStaticKeys?: boolean;
  readonly acknowledgeCountDisclosure?: boolean;
  readonly publicOrigin?: boolean;
  readonly now?: string;
  /** Fail sealing if any query fails `checkCausal()` (§8.2, decision 0131). */
  readonly requireCausal?: boolean;
  /** Fail sealing if any query's `ledger()` contains `"assumed"` or `"opaque"` entries (§8.3, decision 0131). */
  readonly noAssumptions?: boolean;
  /** Fail sealing if any query produces `advise()` advisories (§13, decision 0131). */
  readonly failOnAdvisory?: boolean;
  /** Output format for `handlers` / `endpoints` server artifacts (`"row_binary"` default; decision 0135). */
  readonly format?: "row_binary" | "arrow" | "negotiated";
  /** Omit `entry.governance` from `manifest.json` and emit it in `SealOutput.governance` / sibling `governance.json` (decision 0135). */
  readonly stripGovernance?: boolean;
  /** Optional shared HMAC-SHA256 key to emit detached `SealOutput.signature` (sibling `manifest.sig`) and, when sealing `"endpoints"`, `SealOutput.endpointsSignature` (sibling `endpoints.sig`; decisions 0142, 0208). */
  readonly signKey?: string | Uint8Array;
  /** Optional key identifier embedded in `SealOutput.signature.keyId` and `SealOutput.endpointsSignature.keyId` when `signKey` is set (decisions 0142, 0208). */
  readonly signKeyId?: string;
  /** Target database for synthesized rollup tables and materialized views when `target === "mv"` (decision 0143). */
  readonly mvDatabase?: string;
  /** Precomputed query results keyed by alias when sealing `target: "static"` (ADR 0249). */
  readonly staticData?: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[] | Table | Uint8Array>>;
  /** Artifact payload format for `target: "static"` (`"json"` default, or `"arrow"` IPC bytes; ADR 0249). */
  readonly staticFormat?: "json" | "arrow";
}

/** Options for `sealedTypesOf()` TypeScript manifest declaration generation (`chdf/seal`, decision 0170). */
export interface SealedTypesOptions {
  /** Include JSDoc comments documenting parameters and search options. Default `false`. */
  readonly docs?: boolean;
}

/** Schedule and execution options for ClickHouse Refreshable Materialized Views (`mode: "refreshable"`, decision 0238). */
export interface MvRefreshOptions {
  /** Refresh cadence as a ClickHouse interval literal (e.g. `"5 MINUTE"`, `"1 HOUR"`, `"1 DAY"`). Mutually exclusive with `after`. */
  readonly every?: string;
  /** Delay after the previous refresh completes before starting the next (e.g. `"10 MINUTE"`). Mutually exclusive with `every`. */
  readonly after?: string;
  /** Offset added to `EVERY` schedule ticks (e.g. `"2 MINUTE"`). Valid only with `every`. */
  readonly offset?: string;
  /** Maximum random jitter added to refresh start time (`RANDOMIZE FOR <interval>`, e.g. `"30 SECOND"`). */
  readonly randomize?: string;
  /** Upstream view/table names (`"db.tbl"` or `"tbl"`) this RMV depends on (`DEPENDS ON ...`). */
  readonly dependsOn?: readonly string[];
  /** ClickHouse RMV settings emitted in the `SETTINGS ...` clause (L8-validated). */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** Append refreshed rows instead of atomically replacing the target table (`APPEND`). Default `false`. */
  readonly append?: boolean;
  /** Create the target table empty until the first refresh fires (`EMPTY`). Default `false`. */
  readonly empty?: boolean;
}

/** Options for offline `AggregatingMergeTree` / Refreshable `MergeTree` and `MATERIALIZED VIEW` synthesis (`chdf/seal`, §12.5, decisions 0143, 0238). */
export interface MvSynthesisOptions {
  /** Synthesis mode: `"incremental"` (`AggregatingMergeTree` `State`/`Merge`, default) or `"refreshable"` (`MergeTree` + `REFRESH EVERY/AFTER`, decision 0238). */
  readonly mode?: "incremental" | "refreshable";
  /** Schedule and execution options required when `mode: "refreshable"` (decision 0238). */
  readonly refresh?: MvRefreshOptions;
  /** Target database for the rollup table and materialized view (default: source table's database). */
  readonly database?: string;
  /** Target `AggregatingMergeTree` / `MergeTree` table name (default: `"<source>_mv_<shortHash>_target"`). */
  readonly tableName?: string;
  /** Materialized view name (default: `"<source>_mv_<shortHash>"`). */
  readonly viewName?: string;
  /**
   * Optional `PARTITION BY` group key column name, time-partitioning expression over a group/output key
   * (with optional timezone, e.g. `"toYYYYMM(ts, 'UTC')"`), or tuple of partition expressions
   * (`["toYYYYMM(ts)", "tenant"]` or `"tuple(toYYYYMM(ts), tenant)"`).
   */
  readonly partitionBy?: string | readonly string[];
  /** Optional explicit `ORDER BY` subset/permutation of group keys (incremental) or output columns (refreshable). */
  readonly orderBy?: readonly string[];
  /** Optional catalog for resolving source table schema when the frame carries an untyped `tableRef`. */
  readonly catalog?: Catalog<any, any>;
  /** Optional `ON CLUSTER` identifier (L8-quoted). */
  readonly onCluster?: string;
  /** Emit `SETTINGS materialized_views_populate_atomically = 1` on `CREATE MATERIALIZED VIEW` DDL (ClickHouse 26.8+, ADR 0245). */
  readonly populateAtomically?: boolean;
}

/** Result of offline `AggregatingMergeTree` or Refreshable `MergeTree` `MATERIALIZED VIEW` synthesis (`chdf/seal`, §12.5, decisions 0143, 0238). */
export interface MvSynthesisResult {
  readonly mode?: "incremental" | "refreshable";
  readonly planHash: string;
  readonly source: { readonly database: string; readonly table: string };
  readonly target: { readonly database: string; readonly table: string; readonly view: string };
  /** `CREATE TABLE IF NOT EXISTS ... ENGINE = AggregatingMergeTree() | MergeTree() ...` DDL statement. */
  readonly tableDdl: string;
  /** `CREATE MATERIALIZED VIEW IF NOT EXISTS ... [REFRESH ...] TO ... AS SELECT ...` DDL statement. */
  readonly viewDdl: string;
  /** `INSERT INTO ... SELECT ...` historical backfill template (emitted commented in `ddl`, never run by chdf). */
  readonly backfillSql: string;
  /** Combined administrator-applied offline DDL (`tableDdl` + `viewDdl` + commented `backfillSql`). */
  readonly ddl: string;
  /** L9-normalized rollup read query (`*Merge()` for incremental MVs, direct `SELECT` for refreshable MVs). */
  readonly rollupReadSql: string;
  readonly columns: readonly {
    readonly name: string;
    readonly stateType: string;
    readonly outputType: string;
    readonly role: "key" | "state" | "value";
  }[];
  /** Catalog `TableInfo` descriptor for the synthesized target table. */
  readonly tableSpec: TableInfo;
  /** Typed read `Frame` referencing the synthesized target table (emitted for `mode: "refreshable"`, decision 0238). */
  readonly readFrame?: AnyFrame;
}

/** Partition slice specification accepted by `synthesizeBackfill()` (decision 0238). */
export type BackfillPartitionSpec =
  | string
  | number
  | bigint
  | DateValue
  | {
      readonly id: string;
      readonly value?: string | number | bigint | DateValue;
      readonly from?: string | number | bigint | DateValue | InstantValue;
      readonly to?: string | number | bigint | DateValue | InstantValue;
    };

/** Options for deterministic partition-chunked backfill SQL synthesis (`chdf/seal`, §12.5, decision 0238). */
export interface BackfillSynthesisOptions {
  /** Column name used to slice the source frame into partition chunks (e.g. `"trade_date"` or `"ts"`). */
  readonly partitionColumn: string;
  /** Ordered list of partition slices (exact scalar values or `{ id, value? | from?, to? }` objects). */
  readonly partitions: readonly BackfillPartitionSpec[];
  /** Strategy: `"insert"` (default) or atomic staging-table `"replacePartition"`. */
  readonly mode?: "insert" | "replacePartition";
  /** Optional explicit target column list aligned positionally with the frame output. */
  readonly columns?: readonly string[];
  /** Optional pure ClickHouse partition expression over `partitionColumn` (e.g. `"toYYYYMM(d)"`). */
  readonly partitionBy?: string;
  /** Optional staging table database for `mode: "replacePartition"` (defaults to target database). */
  readonly stagingDatabase?: string;
  /** Optional staging table prefix for `mode: "replacePartition"` (defaults to `"<target>_backfill_stg"`). */
  readonly stagingTablePrefix?: string;
  /** Optional ClickHouse `SETTINGS` emitted on backfill `INSERT` statements (L8-validated). */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** Optional `ON CLUSTER` identifier (L8-quoted). */
  readonly onCluster?: string;
  /** Emit statements with L8-bound `{param:Type}` placeholders (default `true`). */
  readonly parameterized?: boolean;
}

/** One deterministic partition step emitted by `synthesizeBackfill()` (decision 0238). */
export interface BackfillStep {
  readonly index: number;
  readonly partition: string;
  readonly sql: string;
  readonly statements: readonly ExecStatement[];
  readonly params: Readonly<Record<string, BindValue>>;
}

/** Result of deterministic partition backfill synthesis (`chdf/seal`, §12.5, decision 0238). */
export interface BackfillSynthesisResult {
  readonly planHash: string;
  readonly mode: "insert" | "replacePartition";
  readonly target: { readonly database?: string; readonly table: string };
  readonly partitionColumn: string;
  readonly steps: readonly BackfillStep[];
  /** Combined reviewable SQL script joining all steps deterministically. */
  readonly script: string;
}

export type SealableQuery = AnyFrame | ((cat: Catalog<any, any>) => AnyFrame);

/** `chdf/sealed` (§12.4, L11, decision 0142): validate and migrate a legacy `"0.5"` or frozen `"1.0"` manifest to canonical v1.0 shape. */
export declare function migrateManifest(raw: unknown): SealManifest;

/** `chdf/sealed` (§12.2, §12.4, L11, decisions 0083, 0142): validate, migrate, and optionally signature-verify an untrusted `SealManifest`. */
export declare function verifyManifest(raw: unknown, options?: VerifyManifestOptions): SealManifest;

/** `chdf/sealed` (§12.4, L10, decision 0142): deterministic domain-separated canonical JSON payload for signing a `SealManifest` or `EndpointSpecInput[]`. */
export declare function canonicalManifestPayload(manifest: SealManifestInput | readonly EndpointSpecInput[]): string;

/** `chdf/sealed` (§12.4, L10, decision 0142): synchronously sign a `SealManifest` or `EndpointSpecInput[]` using pure-TS RFC 2104 HMAC-SHA256. */
export declare function signManifest(
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  options: SignManifestOptions,
): ManifestSignature;

/** `chdf/sealed` (§12.4, L10, decision 0142): synchronously verify a detached HMAC-SHA256 signature in constant time. */
export declare function verifyManifestSignature(
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  signature: ManifestSignature | string,
  options: VerifyManifestSignatureOptions,
): boolean;

/** `chdf/sealed` (§12.4, L10, decision 0142): asynchronously sign a `SealManifest` or `EndpointSpecInput[]` using WebCrypto Ed25519 or HMAC-SHA256. */
export declare function signManifestAsync(
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  options: SignManifestAsyncOptions,
): Promise<ManifestSignature>;

/** `chdf/sealed` (§12.4, L10, decision 0142): asynchronously verify a detached WebCrypto Ed25519 or HMAC-SHA256 signature. */
export declare function verifyManifestSignatureAsync(
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  signature: ManifestSignature | string,
  options: VerifyManifestSignatureAsyncOptions,
): Promise<boolean>;

/** `chdf/sealed` (§12.2, S23, S25, S26, decision 0083): validate and bind parameters for a sealed entry before sending. */
export declare function bindSealedParams(entry: SealedEntry, values?: Readonly<Record<string, BindValue>>): SealedCall;

/** `chdf/sealed` (§12.2, decision 0083): compiler-free `endpoint` transport executing manifest-locked `SealedCall`s only. */
export declare function createEndpointTransport(options: EndpointTransportOptions): Transport;

/** `chdf/sealed` (§12.2, decision 0083): compiler-free client over a `SealManifest`. */
export declare function createSealedClient<M extends SealedQueriesMap = DynamicSealedQueries>(
  manifest: SealManifestInput,
  options: SealedClientOptions,
): SealedClient<M>;

/** `chdf/sealed` (§12.2, L8, L11, decision 0135): zero-dependency Web-Fetch server gateway for `endpoints.json`. */
export declare function createSealedHandler(
  endpoints: readonly EndpointSpecInput[] | string,
  options: SealedHandlerOptions,
): (request: Request) => Promise<Response>;

/** `chdf/seal` (§12.2, decision 0083): compile frames at build time into a `SealManifest` and target server artifact. */
export declare function seal(queries: Readonly<Record<string, SealableQuery>>, options: SealOptions): SealOutput;

/** `chdf/seal` (§12.2, decision 0083): list deployed hashes not referenced by any manifest (`chdf seal --prune`). */
export declare function pruneHashes(manifests: readonly SealManifestInput[], deployedHashes: readonly string[]): readonly string[];

/** `chdf/seal` (§12.5, L8, L9, L10, decisions 0143, 0238): synthesize offline `AggregatingMergeTree` or Refreshable `MergeTree` `MATERIALIZED VIEW` DDL and read SQL from a frame. */
export declare function synthesizeMv(frame: AnyFrame, options?: MvSynthesisOptions): MvSynthesisResult;

/** `chdf/seal` (§12.5, L8, L10, decision 0238): emit deterministic partition-chunked `INSERT` or atomic `REPLACE PARTITION` backfill SQL plans. */
export declare function synthesizeBackfill(
  frame: AnyFrame,
  target: InsertIntoTarget | QualifiedTableName,
  options: BackfillSynthesisOptions,
): BackfillSynthesisResult;

/** `chdf/seal` (§12.2, L10, decisions 0170, 0217): generate a TypeScript `.d.ts` declaration mapping top-level sealed query aliases (excluding internal `${alias}__options__${param}` aliases, which are nested under `options`) to parameter, row, and options contracts for `createSealedClient<Manifest>()`. */
export declare function sealedTypesOf(
  manifest: SealManifestInput,
  typeName?: string,
  contracts?: string,
  options?: SealedTypesOptions,
): string;

// ============================================================================
// 12. Packs, local execution, fixtures
// ============================================================================

/**
 * A pack is a module of pure functions (§5.6). It patches nothing, adds no
 * key to a column namespace, and expands to core nodes when called, so no
 * plan ever depends on a pack being present.
 *
 * Column operators are a conditional type of the column's type, so they do
 * not resolve inside code that is generic in the schema. A generic pack works
 * on `frame.untyped()` and states its result with `.typed<Out>()`, where
 * `Out` is computed with the helpers below. The default `FrameFn` is that
 * dynamic shape: `frame.untyped().pipe(fn)`.
 *
 *   frame.pipe(ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty" }))
 *   qf.executionVsMid(trades, quotes, { tolerance: "2s" })
 */
export type FrameFn<In extends Schema = DynamicSchema, Out extends Schema = DynamicSchema> = (frame: Frame<In>) => Frame<Out>;

// ---- Schema-level type helpers for pack authors (§5.6) ----------------------

/** Preserves a column's `dtype` from `S[K]`, optionally widening nullability (e.g. `first`/`last` on empty groups). */
export type PreserveCol<S extends Schema, K extends keyof S, ForceNull extends boolean = false> =
  ColType<S[K]["dtype"], Or<S[K]["nullable"], ForceNull>>;

/** Output column type of `.sum()` on `S[K]` (`SumOf<dtype>`). */
export type SumCol<S extends Schema, K extends keyof S, Nullable extends boolean = false> =
  ColType<SumOf<S[K]["dtype"]>, Nullable>;

/** Output column type of `.mean()` or `.wavg()` on `S[K]` (stays `TDecimal` for decimals, S13). */
export type MeanCol<S extends Schema, K extends keyof S> =
  ColType<MeanOf<S[K]["dtype"]>, true>;

/** Output column type of a statistical kernel (`std`, `var`, `quantile`, `ewm`) on `S[K]`. */
export type FloatCol<S extends Schema, K extends keyof S, Nullable extends boolean = true> =
  ColType<FloatOf<S[K]["dtype"]>, Nullable>;

/** Output column type of `count()` or `nunique()` (`UInt64`, non-null). */
export type CountCol = ColType<TInt<64, false>, false>;

/** The public constructors packs build on. */
export interface Builders {
  planOf(frame: AnyFrame): PlanNode;
  exprOf(value: Typed): ExprNode;
  /** A frame over `node`, with the connection, bindings and options of `like`. */
  frame<S extends Schema>(node: PlanNode, like: AnyFrame): Frame<S>;
  row<T extends ValidType, N extends boolean>(node: ExprNode, type: TypeSpec<T, N>): Expr<T, N>;
  agg<T extends ValidType, N extends boolean>(node: ExprNode, type: TypeSpec<T, N>): Agg<T, N>;
  ident(name: string): Ident;
  fnName(name: string): FnName;
}
export declare const build: Builders;

// ---- Time-series helpers (`ts`, §3.2, §5.6; decision 0097) ------------------

export interface OhlcvOptions<
  S extends Schema,
  T extends TemporalKey<S> = TemporalKey<S>,
  P extends NumericKey<S> = NumericKey<S>,
  Q extends NumericKey<S> = never,
  B extends keyof S & string = never,
> {
  /** Date or timestamp column to bucket; defaults to the frame's declared `eventTime` role (decision 0190). */
  readonly on?: T;
  readonly every: DurationInput;
  readonly price: P;
  readonly size?: Q;
  /** Grouping key column(s); omitted aggregates all rows per bucket (matching `Frame.resample`). */
  readonly by?: B | readonly B[];
  /** Intra-bucket ordering for `open`/`close`; when omitted and `on` is given, defaults to `[on, tieBreakSeq]` (if a `tieBreakSeq` role is declared) or `on` (decision 0217). */
  readonly orderBy?: OrderSpec;
  readonly tz?: string;
  readonly label?: "left" | "right";
  readonly fill?: ResampleFill;
}

export type OhlcvSchema<
  S extends Schema,
  T extends TemporalKey<S> = TemporalKey<S>,
  P extends NumericKey<S> = NumericKey<S>,
  Q extends NumericKey<S> = never,
  B extends keyof S & string = never,
> = AsSchema<
  Simplify<
    Pick<S, T | B> & {
      readonly open: PreserveCol<S, P, true>;
      readonly high: PreserveCol<S, P, true>;
      readonly low: PreserveCol<S, P, true>;
      readonly close: PreserveCol<S, P, true>;
    } & ([Q] extends [never]
        ? {}
        : {
            readonly volume: SumCol<S, Q>;
            readonly vwap: MeanCol<S, P>;
          }) & {
        readonly count: CountCol;
      }
  >
>;

export type RollingStatsOptions<
  S extends Schema,
  K extends NumericKey<S>,
  Prefix extends string = `${K}_`,
> = (
  | {
      readonly window: FixedDurationInput;
      readonly on?: TemporalKey<S>;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      /** Uniform time/order column alias for `orderBy` (defaults to `eventTime` role, decision 0190). */
      readonly on?: TemporalKey<S>;
      readonly window?: never;
      readonly closed?: never;
    }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly minPeriods?: number;
  readonly prefix?: Prefix;
};

export type RollingStatsSchema<
  S extends Schema,
  K extends NumericKey<S>,
  Prefix extends string = `${K}_`,
> = AsSchema<{
  readonly [P in keyof S | `${Prefix}mean` | `${Prefix}std` | `${Prefix}min` | `${Prefix}max`]: P extends `${Prefix}mean`
    ? MeanCol<S, K>
    : P extends `${Prefix}std`
      ? FloatCol<S, K>
      : P extends `${Prefix}min` | `${Prefix}max`
        ? PreserveCol<S, K, true>
        : P extends keyof S
          ? S[P]
          : never;
}>;

export interface ReturnsOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_ret`,
  Kind extends "simple" | "diff" | "log" = "simple",
> {
  readonly value: K;
  readonly periods?: number;
  readonly kind?: Kind;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  /** Uniform time/order column alias for `orderBy` (defaults to `eventTime` role, decision 0190). */
  readonly on?: TemporalKey<S>;
  readonly as?: As;
}

export type ReturnsSchema<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_ret`,
  Kind extends "simple" | "diff" | "log" = "simple",
> = AsSchema<Simplify<S & Record<As, Kind extends "diff" ? PreserveCol<S, K, true> : FloatCol<S, K>>>>;

export type EwmaOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_ewma`,
> = (
  | { readonly halflife: FixedDurationInput | { readonly rows: number }; readonly rows?: never }
  | { readonly rows: number; readonly halflife?: never }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  /** Uniform time/order column alias for `orderBy` (defaults to `eventTime` role, decision 0190). */
  readonly on?: TemporalKey<S>;
  readonly as?: As;
};

export type EwmaSchema<
  S extends Schema,
  As extends string,
> = AsSchema<Simplify<S & Record<As, ColType<TFloat, true>>>>;

export type ZScoreOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_zscore`,
> = (
  | {
      readonly window: FixedDurationInput;
      readonly on?: TemporalKey<S>;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      /** Uniform time/order column alias for `orderBy` (defaults to `eventTime` role, decision 0190). */
      readonly on?: TemporalKey<S>;
      readonly window?: never;
      readonly closed?: never;
    }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly minPeriods?: number;
  readonly as?: As;
};

export type ZScoreSchema<
  S extends Schema,
  As extends string,
> = AsSchema<Simplify<S & Record<As, ColType<TFloat, true>>>>;

export interface VwapOptions<
  S extends Schema,
  P extends NumericKey<S>,
  Q extends NumericKey<S>,
  As extends string = "vwap",
> {
  readonly price: P;
  readonly size: Q;
  readonly window?: FixedDurationInput;
  readonly on?: TemporalKey<S>;
  readonly closed?: "right" | "both";
  readonly rows?: number;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly minPeriods?: number;
  readonly as?: As;
}

export type VwapSchema<
  S extends Schema,
  P extends NumericKey<S>,
  As extends string = "vwap",
> = AsSchema<Simplify<S & Record<As, MeanCol<S, P>>>>;

export interface LagFeaturesOptions<
  S extends Schema,
  K extends keyof S & string,
  Lags extends readonly number[],
  Prefix extends string = `${K}_lag`,
> {
  readonly value: K;
  readonly lags: Lags;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  /** Uniform time/order column alias for `orderBy` (defaults to `eventTime` role, decision 0190). */
  readonly on?: TemporalKey<S>;
  readonly prefix?: Prefix;
}

export type LagFeaturesSchema<
  S extends Schema,
  K extends keyof S & string,
  Lags extends readonly number[],
  Prefix extends string = `${K}_lag`,
> = AsSchema<
  Simplify<
    S & {
      readonly [N in Lags[number] as `${Prefix}${N}`]: PreserveCol<S, K, true>;
    }
  >
>;

/** Structural guard matching `Frame<S>` and `LocalFrame<S>` in O(1) without cross-comparing method tables (decision 0220). */
type FrameLike = { readonly untyped: () => unknown; readonly assign: (...args: never[]) => unknown };
type FrameSchemaOf<F> = F extends { readonly sql: unknown }
  ? F extends Frame<infer S>
    ? S
    : DynamicSchema
  : F extends LocalFrame<infer S>
    ? S
    : DynamicSchema;
type SameFrame<F, Out> = F extends { readonly sql: unknown }
  ? Frame<Out extends Schema ? Out : DynamicSchema>
  : LocalFrame<Out extends Schema ? Out : DynamicSchema>;

/** Time-series transforms expanding eagerly to core plan nodes (§3.2, §5.6; exported from `chdf`, decisions 0097, 0220). */
export declare const ts: {
  ohlcv<
    F extends FrameLike,
    const T extends TemporalKey<FrameSchemaOf<F>> = TemporalKey<FrameSchemaOf<F>>,
    const P extends NumericKey<FrameSchemaOf<F>> = NumericKey<FrameSchemaOf<F>>,
    const Q extends NumericKey<FrameSchemaOf<F>> = never,
    const B extends keyof FrameSchemaOf<F> & string = never,
  >(frame: F, options: OhlcvOptions<FrameSchemaOf<F>, T, P, Q, B>): SameFrame<F, OhlcvSchema<FrameSchemaOf<F>, T, P, Q, B>>;
  ohlcv<
    S extends Schema,
    const T extends TemporalKey<S> = TemporalKey<S>,
    const P extends NumericKey<S> = NumericKey<S>,
    const Q extends NumericKey<S> = never,
    const B extends keyof S & string = never,
  >(options: OhlcvOptions<S, T, P, Q, B>): FrameFn<S, OhlcvSchema<S, T, P, Q, B>>;

  rollingStats<
    F extends FrameLike,
    const K extends NumericKey<FrameSchemaOf<F>>,
    const Prefix extends string = `${K}_`,
  >(frame: F, options: RollingStatsOptions<FrameSchemaOf<F>, K, Prefix>): SameFrame<F, RollingStatsSchema<FrameSchemaOf<F>, K, Prefix>>;
  rollingStats<
    S extends Schema,
    const K extends NumericKey<S>,
    const Prefix extends string = `${K}_`,
  >(options: RollingStatsOptions<S, K, Prefix>): FrameFn<S, RollingStatsSchema<S, K, Prefix>>;

  returns<
    F extends FrameLike,
    const K extends NumericKey<FrameSchemaOf<F>>,
    const As extends string = `${K}_ret`,
    const Kind extends "simple" | "diff" | "log" = "simple",
  >(frame: F, options: ReturnsOptions<FrameSchemaOf<F>, K, As, Kind>): SameFrame<F, ReturnsSchema<FrameSchemaOf<F>, K, As, Kind>>;
  returns<
    S extends Schema,
    const K extends NumericKey<S>,
    const As extends string = `${K}_ret`,
    const Kind extends "simple" | "diff" | "log" = "simple",
  >(options: ReturnsOptions<S, K, As, Kind>): FrameFn<S, ReturnsSchema<S, K, As, Kind>>;

  ewma<
    F extends FrameLike,
    const K extends NumericKey<FrameSchemaOf<F>>,
    const As extends string = `${K}_ewma`,
  >(frame: F, options: EwmaOptions<FrameSchemaOf<F>, K, As>): SameFrame<F, EwmaSchema<FrameSchemaOf<F>, As>>;
  ewma<
    S extends Schema,
    const K extends NumericKey<S>,
    const As extends string = `${K}_ewma`,
  >(options: EwmaOptions<S, K, As>): FrameFn<S, EwmaSchema<S, As>>;

  zscore<
    F extends FrameLike,
    const K extends NumericKey<FrameSchemaOf<F>>,
    const As extends string = `${K}_zscore`,
  >(frame: F, options: ZScoreOptions<FrameSchemaOf<F>, K, As>): SameFrame<F, ZScoreSchema<FrameSchemaOf<F>, As>>;
  zscore<
    S extends Schema,
    const K extends NumericKey<S>,
    const As extends string = `${K}_zscore`,
  >(options: ZScoreOptions<S, K, As>): FrameFn<S, ZScoreSchema<S, As>>;

  vwap<
    F extends FrameLike,
    const P extends NumericKey<FrameSchemaOf<F>>,
    const Q extends NumericKey<FrameSchemaOf<F>>,
    const As extends string = "vwap",
  >(frame: F, options: VwapOptions<FrameSchemaOf<F>, P, Q, As>): SameFrame<F, VwapSchema<FrameSchemaOf<F>, P, As>>;
  vwap<
    S extends Schema,
    const P extends NumericKey<S>,
    const Q extends NumericKey<S>,
    const As extends string = "vwap",
  >(options: VwapOptions<S, P, Q, As>): FrameFn<S, VwapSchema<S, P, As>>;

  lagFeatures<
    F extends FrameLike,
    const K extends keyof FrameSchemaOf<F> & string,
    const Lags extends readonly [number, ...number[]],
    const Prefix extends string = `${K}_lag`,
  >(frame: F, options: LagFeaturesOptions<FrameSchemaOf<F>, K, Lags, Prefix>): SameFrame<F, LagFeaturesSchema<FrameSchemaOf<F>, K, Lags, Prefix>>;
  lagFeatures<
    S extends Schema,
    const K extends keyof S & string,
    const Lags extends readonly [number, ...number[]],
    const Prefix extends string = `${K}_lag`,
  >(options: LagFeaturesOptions<S, K, Lags, Prefix>): FrameFn<S, LagFeaturesSchema<S, K, Lags, Prefix>>;
};

// ---- Exact integer statistics (`exact`, §3.2, §17; decisions 0043, 0097) ----

/** Integer scalar types up to 64 bits supported by `exact` (§3.2, §17; decision 0043). */
export type NarrowInt = TInt<8 | 16 | 32 | 64, boolean>;

/** Options for exact variance, standard deviation, and covariance (S12). */
export interface ExactDdofOptions {
  readonly ddof?: 0 | 1;
}

/** Exact integer statistics in `Int256` for ≤64-bit integers (§3.2, §17; S11, S12, S14; decisions 0043, 0097). */
export declare const exact: {
  readonly wavg: <T1 extends NarrowInt, N1 extends boolean, T2 extends NarrowInt, N2 extends boolean>(
    x: Expr<T1, N1>,
    w: Expr<T2, N2>,
  ) => Agg<TFloat, true>;
  readonly var: <T extends NarrowInt, N extends boolean>(
    x: Expr<T, N>,
    options?: ExactDdofOptions,
  ) => Agg<TFloat, true>;
  readonly std: <T extends NarrowInt, N extends boolean>(
    x: Expr<T, N>,
    options?: ExactDdofOptions,
  ) => Agg<TFloat, true>;
  readonly cov: <T1 extends NarrowInt, N1 extends boolean, T2 extends NarrowInt, N2 extends boolean>(
    x: Expr<T1, N1>,
    y: Expr<T2, N2>,
    options?: ExactDdofOptions,
  ) => Agg<TFloat, true>;
};

/** Options for synchronous local execution via `toLocal()` and its terminals (L10). */
export interface LocalFrameOptions {
  /** Deterministic ISO-8601 instant with timezone used for `ago()`, `now()`, and `last()` (L10: never reads wall clock). */
  readonly now?: string;
}

/** Join options for `LocalFrame.semiJoin` and `LocalFrame.antiJoin` (decisions 0183, 0214). */
export interface LocalFilterJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
> {
  /** Same-named key column(s), or a `{ leftKey: "rightKey" }` map. Left key names stay in the output (S9). */
  readonly on: On;
  /** Extra conditions beyond key equality. */
  readonly where?: (left: RowOf<L>, right: RowOf<R>) => BoolValue | readonly BoolValue[];
  /** Makes NULL keys match each other (S6). */
  readonly nullsEqual?: boolean;
  /** Default `"m:m"`, with `A-FANOUT` in `advise()` when the right side has no uniqueness evidence (S7, decision 0214). */
  readonly expect?: JoinCardinality;
  /** Runs a runtime uniqueness check on the side(s) named by `expect`, throwing `E-LAW` on duplicates (decisions 0194, 0200, 0214). */
  readonly validate?: boolean;
}

/** Join options for `LocalFrame.fullJoin` (decisions 0189, 0214). */
export interface LocalFullJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> extends LocalFilterJoinOptions<L, R, On> {
  /** Appended to colliding right-side column names. Default `"_right"` (S9). */
  readonly suffix?: RS;
  /** Pick or alias right-side columns inline without wrapping `right.select(...)` (decision 0189). */
  readonly select?: Sel;
}

/** Join options for `LocalFrame.leftJoin` (and base for `LocalJoinOptions`, decisions 0118, 0183, 0189, 0214). */
export interface LocalLeftJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> extends LocalFullJoinOptions<L, R, On, RS, Sel> {
  /** Where both sides have `knownAt`, an inner or left join writes the later of the two into the left side's column and keeps the role (§8.1, decision 0214). */
  readonly knownAt?: "later";
  /** Where both sides have `recordedAt`, an inner or left join writes the later of the two into the left side's column and keeps the role (§8.1, decision 0214). */
  readonly recordedAt?: "later";
}

/** Join options for `LocalFrame.join` (decisions 0118, 0151, 0189, 0214). */
export interface LocalJoinOptions<
  L extends Schema,
  R extends Schema,
  On extends JoinOn<L, R>,
  How extends "inner" | "left" | "full" | "semi" | "anti" = "inner",
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> extends LocalLeftJoinOptions<L, R, On, RS, Sel> {
  readonly how?: How;
}

/** Options for synchronous `LocalFrame.values()` discovery (L10, decision 0214). */
export type LocalValuesOptions = DistinctValuesOptions & LocalFrameOptions & {
  /** Default 100. Truncated lists mark `complete: false`. */
  readonly limit?: number;
  /** Optional recency window (`last(window)`) over the frame's `eventTime` role. Marks `complete: false`. */
  readonly window?: FixedDurationInput;
} & (
  | { readonly counts?: true; readonly order?: "count" | "value" }
  | { readonly counts: false; readonly order?: "value" }
);

/** Join options for `LocalFrame.crossJoin` (decision 0189). */
export interface LocalCrossJoinOptions<
  L extends Schema,
  R extends Schema,
  RS extends string = "_right",
  Sel extends JoinSelect<R> | undefined = undefined,
> {
  /** Filter predicate evaluated over left and right rows. */
  readonly where?: (left: RowOf<L>, right: RowOf<R>) => BoolValue | readonly BoolValue[];
  /** Appended to colliding right-side column names. Default `"_right"` (S9). */
  readonly suffix?: RS;
  /** Pick or alias right-side columns inline without wrapping `right.select(...)` (decision 0189). */
  readonly select?: Sel;
}

export interface LocalGrouped<S extends Schema, Keys extends Schema | keyof S = keyof S> {
  agg<R extends AggRecord, const Totals extends boolean = false>(
    build: ((r: RowOf<S>) => R) | R,
    options?: { readonly totals?: Totals },
  ): LocalFrame<
    KeepDynamic<S, Simplify<(Totals extends true ? NullableKeys<GroupedKeys<S, Keys>> : GroupedKeys<S, Keys>) & SchemaOf<R>>>,
    IsDynamic<S> extends true ? any : keyof GroupedKeys<S, Keys> & string
  >;
  /** Sugar for `.agg({ [as]: count() })` (default `as = "count"`, decision 0188). */
  count<const As extends string = "count">(
    as?: As,
  ): LocalFrame<
    KeepDynamic<S, Simplify<GroupedKeys<S, Keys> & { readonly [P in As]: ColType<TInt<64, false>, false> }>>,
    IsDynamic<S> extends true ? any : keyof GroupedKeys<S, Keys> & string
  >;
  /** Append a ratio-safe grand-total row with NULL scalar group keys when aggregating (decision 0188). */
  withTotals(): LocalGrouped<S, AsSchema<NullableKeys<GroupedKeys<S, Keys>>>>;
  /** Emit hierarchical prefix subtotals and grand total with NULL subtotal keys (decision 0193). */
  withRollup(): LocalGrouped<S, AsSchema<NullableKeys<GroupedKeys<S, Keys>>>>;
  /** Emit all 2^k grouping-set combinations with NULL subtotal keys (decision 0193). */
  withCube(): LocalGrouped<S, AsSchema<NullableKeys<GroupedKeys<S, Keys>>>>;
}

/**
 * Local execution (§3.2, §5.7; exported from `chdf`, decisions 0097, 0118, 0122, 0129, 0133, 0139, 0151, 0172, 0183, 0188):
 * a listed subset over a fetched table, each verb parity-tested against the server. Anything outside the listed
 * subset throws `E-UNSUPPORTED-LOCAL`.
 *
 * L1: a local frame is not thenable.
 * L2: columns live under `c`; no verb shares a namespace with them.
 */
export interface LocalFrame<S extends Schema = DynamicSchema, GK extends string = any> {
  readonly then?: never;
  /**
   * Frozen, null-prototype column namespace of own data properties (L2, decision 0183).
   * Reused across schema-preserving verbs, and schema-changing verbs share unchanged column expressions.
   */
  readonly c: RowOf<S>;
  /** For names that are not identifiers: `local.col("http.route")` (decision 0183). */
  col<K extends keyof S & string>(name: K): RowOf<S>[K];
  filter(...predicates: readonly Predicate<S>[]): LocalFrame<S>;
  /** Filter rows using window (or mixed row/window) predicates without manual `assign -> filter -> drop` staging (decisions 0139, 0178). */
  qualify(...predicates: readonly Predicate<S>[]): LocalFrame<S>;
  select<const K extends keyof S & string>(...names: SelectNames<S, K>): LocalFrame<DynamicPick<S, K>>;
  select<R extends ExprRecord>(build: (r: RowOf<S>) => R): LocalFrame<KeepDynamic<S, Simplify<SchemaOf<R>>>>;
  select<const R extends SelectRecord<S>>(spec: R): LocalFrame<KeepDynamic<S, Simplify<SelectSchema<S, R>>>>;
  select<const Items extends readonly [SelectItem<S>, SelectItem<S>, ...SelectItem<S>[]]>(
    ...items: Items
  ): LocalFrame<KeepDynamic<S, AsSchema<Simplify<MergeSelectItems<S, Items>>>>>;
  select<const Sel extends ColSelector<any>>(selector: Sel): LocalFrame<KeepDynamic<S, ColSelectorPick<S, Sel>>>;
  select<const Items extends readonly [SelectItem<S> | ColSelector<any>, SelectItem<S> | ColSelector<any>, ...(SelectItem<S> | ColSelector<any>)[]]>(
    ...items: Items
  ): LocalFrame<DynamicSchema>;
  /** Select every column whose name matches a regex or predicate; desugars to `select()` (throws `E-TYPE` if none match, decision 0188). */
  selectMatching(pattern: RegExp | ((name: keyof S & string) => boolean)): LocalFrame<DynamicSchema>;
  drop<const K extends keyof S & string = never>(...names: readonly K[]): LocalFrame<DynamicOmit<S, K>>;
  drop<const Sel extends ColSelector<any>>(selector: Sel): LocalFrame<KeepDynamic<S, ColSelectorOmit<S, Sel>>>;
  drop(...items: readonly ((keyof S & string) | ColSelector<any>)[]): LocalFrame<DynamicSchema>;
  /** Drop every column whose name matches a regex or predicate; desugars to `drop()` (no-op if none match). */
  dropMatching(pattern: RegExp | ((name: keyof S & string) => boolean)): LocalFrame<DynamicSchema>;
  rename<const M extends { readonly [K in keyof S]?: string }>(
    names: M,
  ): LocalFrame<KeepDynamic<S, AsSchema<Simplify<Renamed<S, M>>>>>;
  /** Rename columns via callback, regex replacement, or `{ prefix?, suffix?, match? }`; desugars to `rename()` (no-op if unchanged). */
  renameWith<const P extends string = "", const Suf extends string = "">(
    options: { readonly prefix?: P; readonly suffix?: Suf; readonly match?: never },
  ): LocalFrame<KeepDynamic<S, AsSchema<Simplify<{ readonly [K in keyof S & string as `${P}${K}${Suf}`]: S[K] }>>>>;
  renameWith(
    options: { readonly prefix?: string; readonly suffix?: string; readonly match: RegExp | ((name: keyof S & string) => boolean) },
  ): LocalFrame<DynamicSchema>;
  renameWith(fn: (name: keyof S & string) => string): LocalFrame<DynamicSchema>;
  renameWith(pattern: RegExp, replacement: string): LocalFrame<DynamicSchema>;
  assign<R extends ExprRecord>(build: ((r: RowOf<S>) => R) | R): LocalFrame<Assigned<S, R>>;
  /** Apply a transform `(expr, name) => expr` across multiple columns in one call; desugars to `assign()` (decision 0188). */
  assignEach<const K extends keyof S & string = never, Out extends RowValue = RowValue>(
    cols: readonly K[],
    fn: (col: RowOf<S>[K], name: K) => Out,
  ): LocalFrame<AssignEachSchema<S, K, Out>>;
  assignEach<const Sel extends ColSelector<any>, Out extends RowValue = RowValue>(
    selector: Sel,
    fn: (col: RowOf<DynamicSchema>[string], name: keyof S & string) => Out,
  ): LocalFrame<DynamicSchema>;
  assignEach(
    pattern: RegExp | ((name: keyof S & string) => boolean),
    fn: (col: RowOf<DynamicSchema>[string], name: keyof S & string) => RowValue,
  ): LocalFrame<DynamicSchema>;
  /** Replace SQL NULLs across one or more columns in a single call; desugars to `assign()` and narrows non-null fallbacks statically (decision 0188). */
  fillNull<const R extends FillNullSpec<S>>(spec: R): LocalFrame<FillNullSchema<S, R>>;
  fillNull<R extends FillNullSpec<S>>(build: (r: RowOf<S>) => R): LocalFrame<FillNullSchema<S, R>>;
  /** Drop rows where any nullable column (0 args, known schema) or any named column is NULL; desugars to `filter(col.notNull())`, proves `law.notNull`, and narrows nullability to `false` (decision 0188). */
  dropNull(): LocalFrame<DropNull<S>>;
  dropNull<const K extends keyof S & string>(...cols: readonly [K, ...K[]]): LocalFrame<DropNull<S, K>>;
  /** Cast one or more columns via `{ [col]: TypeSpec }`; desugars to `assign(r => ({ [col]: r[col].cast(typeSpec) }))` (decision 0188). */
  cast<const R extends CastSpec<S>>(spec: R): LocalFrame<CastSchema<S, R>>;
  distinct(): LocalFrame<S>;
  distinctValues<K extends keyof S & string>(
    column: K,
    options?: DistinctValuesOptions,
  ): LocalFrame<{ readonly value: S[K] }>;
  valueCounts<K extends keyof S & string>(
    column: K,
    options?: ValueCountsOptions,
  ): LocalFrame<{ readonly value: S[K]; readonly count: ColType<TInt<64, false>, false> }, "value">;
  /** Count rows per key group (`groupBy(keys, { dropNull }).agg({ [as]: count() })`, sorted descending by count by default, decision 0188). */
  countBy<const K extends keyof S & string, const As extends string = "count">(
    keys: readonly [K, ...K[]],
    options?: CountByOptions<As>,
  ): LocalFrame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly [P in As]: ColType<TInt<64, false>, false> }>>, K>;
  countBy<const K extends keyof S & string>(
    ...keys: readonly [K, ...K[]]
  ): LocalFrame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly count: ColType<TInt<64, false>, false> }>>, K>;
  countBy<const K extends keyof S & string, const As extends string = "count">(
    ...args: readonly [K, ...K[], CountByOptions<As>]
  ): LocalFrame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly [P in As]: ColType<TInt<64, false>, false> }>>, K>;
  nanToNull(): LocalFrame<NanToNull<S>>;
  last(back: FixedDurationInput, options?: { readonly on?: TemporalKey<S>; readonly tz?: string; readonly now?: string }): LocalFrame<S>;
  explode<const K extends keyof S & string, const As extends string = K, const Outer extends boolean = false>(
    column: K,
    options?: ExplodeOptions<As, Outer>,
  ): LocalFrame<Exploded<S, K, As, Outer>>;
  /** Unpivot wide columns into long `(nameAs, valueAs)` rows, unifying compatible column types (decision 0193). */
  unpivot<
    const Cols extends readonly [keyof S & string, ...(keyof S & string)[]] | readonly (keyof S & string)[],
    const NameAs extends string = "name",
    const ValueAs extends string = "value",
  >(
    options: UnpivotOptions<S, Cols, NameAs, ValueAs>,
  ): LocalFrame<UnpivotSchema<S, Cols, NameAs, ValueAs>>;
  /** Pure deterministic row-hash sampling matching `Frame.sample()` options without randomness (L10, decision 0193). */
  sample(rateOrRows: number, options?: SampleOptions): LocalFrame<S>;
  sortBy(...keys: readonly SortSpec<S>[]): LocalFrame<S, GK>;
  /** Lexicographic keyset cursor seek over the active `sortBy()` keys (throws `E-ORDER` if unsorted; ADR 0240). */
  after(cursor: string | CursorInput<S>): LocalFrame<S, GK>;
  limit(n: number, options?: { readonly offset?: number }): LocalFrame<S>;
  limitBy<const K extends keyof S & string>(n: number, options: { readonly by: K | readonly K[]; readonly offset?: number }): LocalFrame<S>;
  /** Keep top `n` rows globally or per `{ by }` group (with optional `{ ties: true }` via `rank().over().le(n)`, decision 0188). */
  topN<const K extends keyof S & string = never>(
    n: number,
    orderBy: TopNOrder<S>,
    options?: TopNOptions<K>,
  ): LocalFrame<S>;
  head(n?: number, options?: LocalFrameOptions): Table<S>;
  /** Evaluate and return the last `n` rows (default `10`, decision 0233). */
  tail(n?: number, options?: LocalFrameOptions): Table<S>;
  show(n?: number, options?: LocalFrameOptions): Table<S>;
  groupBy<const K extends keyof S & string>(keys: K | readonly K[], options?: GroupByOptions): LocalGrouped<S, K>;
  groupBy(selector: ColSelector<any>, options?: GroupByOptions): LocalGrouped<S, Schema>;
  groupBy<K extends ExprRecord>(keys: (r: RowOf<S>) => K, options?: GroupByOptions): LocalGrouped<S, SchemaOf<K>>;
  groupBy<K extends GroupKeyRecord<S>>(keys: K, options?: GroupByOptions): LocalGrouped<S, Simplify<GroupKeyRecordSchema<S, K>>>;
  groupBy<const Items extends readonly [GroupKeyItem<S>, GroupKeyItem<S>, ...GroupKeyItem<S>[]]>(
    ...keys: Items
  ): LocalGrouped<S, AsSchema<Simplify<MergeGroupItems<S, Items>>>>;
  groupBy<const Items extends readonly [GroupKeyItem<S>, GroupKeyItem<S>, ...GroupKeyItem<S>[]]>(
    ...args: readonly [...Items, GroupByOptions]
  ): LocalGrouped<S, AsSchema<Simplify<MergeGroupItems<S, Items>>>>;
  groupBy<const Items extends readonly [GroupKeyItem<S> | ColSelector<any>, GroupKeyItem<S> | ColSelector<any>, ...(GroupKeyItem<S> | ColSelector<any>)[]]>(
    ...keys: Items
  ): LocalGrouped<S, DynamicSchema>;
  groupBy<const Items extends readonly [GroupKeyItem<S> | ColSelector<any>, GroupKeyItem<S> | ColSelector<any>, ...(GroupKeyItem<S> | ColSelector<any>)[]]>(
    ...args: readonly [...Items, GroupByOptions]
  ): LocalGrouped<S, DynamicSchema>;
  agg<R extends AggRecord>(build: ((r: RowOf<S>) => R) | R): LocalFrame<KeepDynamic<S, Simplify<SchemaOf<R>>>>;
  /** Malloy-style `nest(name, spec)` collecting nested child rows per parent group in memory with ClickHouse parity (ADR 0250). */
  nest(name: string, spec: NestSpec<S>): LocalFrame<DynamicSchema>;
  /** Append a ratio-safe grand-total row with NULL scalar group keys to a grouped local frame (decision 0188). */
  withTotals(): LocalFrame<KeepDynamic<S, AsSchema<Simplify<WithTotalsSchema<S, GK>>>>>;
  /** Pivot rows into wide columns using conditional `.where(r[on].eq(val))` aggregations (auto-inferring `values` for `TEnum` columns; `agg` defaults to `count()`, decision 0188). */
  pivot<
    On extends keyof S & string,
    const By extends keyof S & string = never,
    const Vals extends readonly PivotValue<S, On>[] | undefined = undefined,
    A extends AggValue | FormulaValue = Agg<TInt<64, false>, false>,
    const Total extends string | boolean | undefined = undefined,
  >(
    options: PivotOptions<S, On, By, Vals, A, Total> & CheckPivotValues<S, On, NoInfer<Vals>>,
  ): LocalFrame<PivotSchema<S, By, On, Vals, A, Total>, [By] extends [never] ? any : By>;
  resample<
    On extends TemporalKey<S> = TemporalKey<S>,
    const K extends keyof S & string = never,
    const Fill extends ResampleFill = "none",
  >(
    every: DurationInput,
    options?: ResampleOptions<S, On, K, Fill>,
  ): {
    agg<R extends AggRecord>(
      build: ((r: RowOf<S>) => R) | R,
    ): LocalFrame<KeepDynamic<S, Simplify<Pick<S, K> & { readonly [P in On]: ColType<TTime, false> } & FilledSchema<R, Fill>>>>;
  };
  join<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
    How extends "inner" | "left" | "full" | "semi" | "anti" = "inner",
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options: LocalJoinOptions<S, S2, On, How, RS, Sel> & CheckJoinBrands<S, S2, On>,
  ): LocalFrame<Joined<S, S2, On, How, RS, Sel>>;
  leftJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options: LocalLeftJoinOptions<S, S2, On, RS, Sel> & CheckJoinBrands<S, S2, On>,
  ): LocalFrame<Joined<S, S2, On, "left", RS, Sel>>;
  /** Sugar for `join(right, { ...options, how: "full" })` (§3.1 rule 7, decision 0189). */
  fullJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options: LocalFullJoinOptions<S, S2, On, RS, Sel> & CheckJoinBrands<S, S2, On>,
  ): LocalFrame<Joined<S, S2, On, "full", RS, Sel>>;
  /** Cartesian product (`CROSS JOIN`) with optional `where` filter, `suffix`, and inline right-column `select` (decision 0189). */
  crossJoin<
    S2 extends Schema,
    RS extends string = "_right",
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options?: LocalCrossJoinOptions<S, S2, RS, Sel>,
  ): LocalFrame<Joined<S, S2, never, "inner", RS, Sel>>;
  /** Sugar for `join(right, { ...options, how: "semi" })` (§3.1 rule 7, decision 0183). */
  semiJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options: LocalFilterJoinOptions<S, S2, On> & CheckJoinBrands<S, S2, On>,
  ): LocalFrame<S>;
  /** Sugar for `join(right, { ...options, how: "anti" })` (§3.1 rule 7, decision 0183). */
  antiJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2>,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options: LocalFilterJoinOptions<S, S2, On> & CheckJoinBrands<S, S2, On>,
  ): LocalFrame<S>;
  /** Join this local frame with local data in-memory with identical semantics to `Frame.joinLocal()` (ADR 0247). */
  joinLocal<S2 extends Schema>(
    localData: Table<S2> | LocalFrame<S2> | ExternalTable<S2>,
    on: string | Readonly<Record<string, string>> | readonly (string | Readonly<Record<string, string>>)[],
    options?: JoinLocalOptions<S2>,
  ): LocalFrame<DynamicSchema>;
  joinLocal<Spec extends SchemaSpec>(
    localData: readonly InlineRowOf<Spec>[],
    on: string | Readonly<Record<string, string>> | readonly (string | Readonly<Record<string, string>>)[],
    options: JoinLocalOptions<SchemaOfSpec<Spec>> & { readonly schema: Spec },
  ): LocalFrame<DynamicSchema>;
  joinLocal<Row extends object>(
    localData: readonly Row[],
    on: string | Readonly<Record<string, string>> | readonly (string | Readonly<Record<string, string>>)[],
    options?: JoinLocalOptions<InferredInlineSchema<Row>>,
  ): LocalFrame<DynamicSchema>;
  /** Join each left row to the nearest right row in time (`time` defaults from left/right `eventTime` roles or accepts a shared column name, S20, decisions 0189, 0218). */
  asofJoin<
    S2 extends Schema,
    const On extends JoinOn<S, S2> = never,
    How extends "left" | "inner" = "left",
    RS extends string = "_right",
    Status extends string = never,
    const Sel extends JoinSelect<S2> | undefined = undefined,
  >(
    right: LocalFrame<S2> | Table<S2> | ExternalTable<S2>,
    options?: AsofOptions<S, S2, On, How, RS, Status, Sel> & CheckJoinBrands<S, S2, On>,
  ): LocalFrame<AsofJoined<S, S2, On, How, RS, Status, Sel>>;
  union(...others: readonly (LocalFrame<S> | Table<S>)[]): LocalFrame<S>;
  /** Schema-widening `UNION ALL` aligning columns by name in first-seen order (`allowMissing` defaults to `true`, decision 0178). */
  unionByName<S2 extends Schema, const AllowMissing extends boolean = true>(
    other: LocalFrame<S2> | Table<S2>,
    options?: UnionByNameOptions<AllowMissing>,
  ): LocalFrame<UnionByName<S, S2, AllowMissing>>;
  unionByName<
    const Others extends readonly [LocalFrame<any> | Table<any>, LocalFrame<any> | Table<any>, ...(LocalFrame<any> | Table<any>)[]],
    const AllowMissing extends boolean = true,
  >(
    ...args: readonly [...Others, UnionByNameOptions<AllowMissing>]
  ): LocalFrame<LocalUnionByNameMany<S, Others, AllowMissing>>;
  unionByName<const Others extends readonly [LocalFrame<any> | Table<any>, LocalFrame<any> | Table<any>, ...(LocalFrame<any> | Table<any>)[]]>(
    ...others: Others
  ): LocalFrame<LocalUnionByNameMany<S, Others, true>>;
  /** Deduplicate rows keeping one whole row per key group (`LIMIT 1 BY`, with optional inline `{ orderBy, tieBreak }` sort, S10, decisions 0178, 0218). */
  dedup<const K extends keyof S & string>(keys: K | readonly K[], options?: DedupOptions<S>): LocalFrame<S>;
  dedup<const K extends keyof S & string>(...keys: readonly [K, K, ...K[]]): LocalFrame<S>;
  dedup<const K extends keyof S & string>(...args: readonly [K, K, ...K[], DedupOptions<S>]): LocalFrame<S>;
  /** One row per key: the last by `orderBy`, with every column taken from that row (`key` defaults from `entityKeys`, `orderBy` defaults from `[eventTime, tieBreakSeq]`, and omitted `nulls` defaults to `"first"` so non-NULL values win over NULL, S10, decisions 0218, 0225). */
  latestBy<const K extends keyof S & string = keyof S & string>(
    options?: { readonly key?: K | readonly K[]; readonly orderBy?: OrderSpec },
  ): LocalFrame<S>;
  /** Assert one or more structural, domain, or causal laws (`law.unique`, `law.notNull`, `law.between`, `law.in`, `law.matches`, `law.causal`) on the local frame (§8.3, decisions 0191, 0214). */
  expect(
    law: LawSpec<keyof S & string> | readonly LawSpec<keyof S & string>[],
    options?: ExpectOptions,
  ): LocalFrame<S>;
  expect(
    ...laws: readonly [LawSpec<keyof S & string>, LawSpec<keyof S & string>, ...LawSpec<keyof S & string>[]]
  ): LocalFrame<S>;
  expect(
    ...args: readonly [LawSpec<keyof S & string>, LawSpec<keyof S & string>, ...LawSpec<keyof S & string>[], ExpectOptions]
  ): LocalFrame<S>;
  /** Binds parameters referenced via `param()` / `param.optional()`. Unknown bound names fail `E-PARAM`; missing required parameters fail `E-UNBOUND` at evaluation (S25, S26, decision 0214). */
  bind(values: { readonly [param: string]: BindValue }): LocalFrame<S, GK>;
  /**
   * Declares roles for this local frame from this point on (§4.3, §8, decision 0214).
   * Counts as annotated, drives role-defaulted `last()`/`resample()`/`shift()`/`roll()`/`asofJoin()`/`latestBy()`,
   * and narrows inline declared dimension `values` on `TStr` columns to `TStr<Hint>`.
   */
  withRoles<const R extends ScopedRoles<keyof S & string> & CheckScopedRoleKeys<R, keyof S & string>>(
    roles: R,
  ): LocalFrame<WithRoleHints<S, R>>;
  /** Pipe through a compatible `FrameFn` pack transform or a local transform (decision 0129, 0190). */
  pipe<Out extends Schema>(fn: FrameFn<S, Out>): LocalFrame<Out>;
  pipe<Out>(fn: (frame: LocalFrame<S>) => Out): Out;
  /** Invoke `fn(this)` synchronously for inspection (e.g. `info()`, `roles()`, `checkCausal()`, `describe()`) and return `this` unchanged (L1, L10, decision 0133). */
  tap(fn: (frame: this) => void): this;
  /** Dynamic-schema view of the same `LocalFrame` for generic helpers and packs (decision 0129). */
  untyped(): LocalFrame<DynamicSchema>;
  /** Static-only schema assertion (erased at runtime), mirroring `Frame.typed()` (decision 0129). */
  typed<S2 extends Schema>(): LocalFrame<S2>;
  /** Pure synchronous schema and role summary for this `LocalFrame` (L10, decisions 0129, 0214). */
  info(): FrameInfo;
  /** What the columns mean here, and every role a verb on the way could not keep (§8.1, L12, decision 0214). */
  roles(): FrameRoles;
  /** Everything this local pipeline relies on without proof (§8.3, L10, decision 0183). */
  ledger(): Ledger;
  /** Local-applicable static advisories (`A-FANOUT`, `A-NONUNIQUE-ORDER`, `A-ROLE-DERIVED`, `A-MODEL-ASSUMPTION`, `A-NONCAUSAL`, `A-ASSUMED-LAG`, `A-SCHEME-MISMATCH`, `A-DECIMAL-SCALE`, `A-INT-WRAP`, `A-VALUE-OUTSIDE`, §13, L10, decision 0214). */
  advise(): AdvisoryList;
  /** Causal check against declared roles across the local pipeline (§8.2, L10, decision 0214). */
  checkCausal(options?: CausalCheckOptions<keyof S & string>): CausalCertificate;
  /** Pure synchronous value discovery for one column, matching `Frame.values()` without network I/O (L10, decision 0214). */
  values<K extends keyof S & string>(
    column: K,
    options?: LocalValuesOptions,
  ): ValueList<JsOf<S[K]>>;
  /** Pure synchronous per-column summary statistics (`nulls`, `nans`, `distinct`, `min`, `max`, `mean`, `top`) over the local rows (L10, decision 0129). */
  describe<const K extends keyof S & string = keyof S & string>(
    options?: { readonly columns?: readonly K[]; readonly top?: number; readonly now?: string },
  ): Profile<K>;
  /** Returns the single row; throws `ChdfError` (`E-LAW`) if the result has 0 rows or more than 1 row (L10, decision 0183). */
  one(options?: LocalFrameOptions): RowJs<S>;
  /** Returns the single row, or `undefined` if empty; throws `ChdfError` (`E-LAW`) if more than 1 row (L10, decision 0183). */
  maybeOne(options?: LocalFrameOptions): RowJs<S> | undefined;
  /** The first value of one column, or `null` when empty (or throws `E-LAW` when `strict: true` and count !== 1) (L10, decisions 0183, 0219). */
  scalar<K extends keyof S & string = keyof S & string>(
    options: LocalFrameOptions & { readonly strict: true },
  ): JsOf<S[K]>;
  scalar<K extends keyof S & string = keyof S & string>(
    options?: LocalFrameOptions & { readonly strict?: boolean },
  ): Js<S[K]["dtype"]> | null;
  scalar<K extends keyof S & string = keyof S & string>(
    column: K | undefined,
    options: LocalFrameOptions & { readonly strict: true },
  ): JsOf<S[K]>;
  scalar<K extends keyof S & string = keyof S & string>(
    column?: K,
    options?: LocalFrameOptions & { readonly strict?: boolean },
  ): Js<S[K]["dtype"]> | null;
  /** Returns `true` iff the local frame yields at least one row (L10, decision 0186). */
  exists(options?: LocalFrameOptions): boolean;
  /** Returns the exact row count of the local frame as a `bigint` (L10, decision 0186). */
  count(options?: LocalFrameOptions): bigint;
  collect(options?: LocalFrameOptions): Table<S>;
  /** Materialize this local frame and encode the resulting `Table` as ArrowStream IPC bytes (`E-CAPABILITY` if `@chdf/chdf/arrow` is not registered, decision 0183). */
  toArrow(options?: LocalFrameOptions): Uint8Array;
}
export declare function toLocal<S extends Schema>(table: Table<S>, options?: LocalFrameOptions): LocalFrame<S>;
export declare function toLocal<S extends Schema>(frame: ExternalTable<S>, options?: LocalFrameOptions): LocalFrame<S>;
export declare function toLocal(table: AnyTable, options?: LocalFrameOptions): LocalFrame<DynamicSchema>;
export declare function toLocal<Row extends object>(rows: readonly Row[], options?: LocalFrameOptions): LocalFrame<InferredInlineSchema<Row>>;
export declare function toLocal<Spec extends SchemaSpec>(
  rows: readonly object[],
  schema: Spec,
  options?: LocalFrameOptions,
): LocalFrame<SchemaOfSpec<Spec>>;

declare const EXTERNAL_TABLE_BRAND: unique symbol;

/** Serialized HTTP multipart external temporary table attachment (ADR 0247). */
export interface ExternalTablePart {
  readonly name: string;
  readonly structure: string;
  readonly format: "JSONEachRow" | "RowBinary";
  readonly body: Uint8Array;
  readonly rowCount: number;
  readonly hash: string;
}

/** Optional payload size caps for `externalTable()` / `joinLocal()` (ADR 0247). */
export interface ExternalTableOptions {
  /** Maximum serialized byte length (default 16 MiB, throws `E-BUDGET`). */
  readonly maxExternalBytes?: number;
  /** Maximum row count (default 100,000, throws `E-BUDGET`). */
  readonly maxExternalRows?: number;
}

/** A `Frame` backed by an in-memory external temporary table payload (HTTP multipart / `chdb` / `toLocal()`, ADR 0247). */
export interface ExternalTable<S extends Schema = DynamicSchema> extends Frame<S> {
  readonly [EXTERNAL_TABLE_BRAND]: true;
}

/** Options accepted by `frame.joinLocal(localData, on, options?)` (ADR 0247). */
export interface JoinLocalOptions<_S2 extends Schema = DynamicSchema> extends ExternalTableOptions {
  readonly how?: JoinHow;
  readonly kind?: JoinHow | "asof";
  readonly schema?: SchemaSpec;
  readonly name?: string;
  readonly suffix?: string;
  readonly nullsEqual?: boolean;
  readonly where?: (...args: readonly any[]) => any;
  readonly select?: readonly string[] | Readonly<Record<string, string>>;
  readonly expect?: JoinCardinality;
  readonly validate?: boolean;
  readonly knownAt?: "later";
  readonly recordedAt?: "later" | { readonly right?: string; readonly cutoff?: any; readonly allowExact?: boolean };
  readonly time?: string | readonly [string, string];
  readonly direction?: "backward" | "forward";
  readonly allowExact?: boolean;
  readonly tolerance?: FixedDurationInput;
  readonly tieBreak?: "unique" | readonly any[];
  readonly validateMatch?: { readonly valid: any; readonly as: string };
}

/**
 * Create a typed external temporary table frame from a `Table`, `LocalFrame`, or JS row array (ADR 0247).
 * Lowers to HTTP `multipart/form-data` external tables on remote ClickHouse (zero `CREATE TABLE` DDL; works
 * with `readonly=1` users), zero-IPC `chdb.registerArrowTable` (or temp table fallback) on `connectLocal()`,
 * and in-memory execution under `toLocal()`.
 */
export declare function externalTable<S extends Schema>(
  name: string,
  data: Table<S> | LocalFrame<S> | ExternalTable<S>,
  options?: ExternalTableOptions,
): ExternalTable<S>;
export declare function externalTable<Spec extends SchemaSpec>(
  name: string,
  rows: readonly InlineRowOf<Spec>[],
  schema: Spec,
  options?: ExternalTableOptions,
): ExternalTable<SchemaOfSpec<Spec>>;
export declare function externalTable<Row extends object>(
  name: string,
  rows: readonly Row[],
  options?: ExternalTableOptions,
): ExternalTable<InferredInlineSchema<Row>>;

/**
 * Canonical source (§3.2, §5.4; exported from `chdf`, decisions 0060, 0066,
 * 0076, 0097): formats a plan as one canonical chain of source text so that
 * `parseSource(toSource(plan))` is `plan`.
 */
export declare function toSource(plan: Plan): string;

/**
 * Canonical source (§3.2, §5.4; exported from `chdf`, decisions 0060, 0066,
 * 0076, 0097): parses a canonical chain with the safe evaluator—no `eval`, and
 * the same checks and limits as `loadPlan`.
 */
export declare function parseSource(source: string, options: LoadOptions): Plan;

/** Category of a documented chdf symbol in `chdf/guide` (decisions 0100, 0129). */
export type FunctionCategory = "constructor" | "verb" | "terminal" | "operator" | "builtin" | "helper" | "pack" | "custom";

/** Structured plain-English explanation of one chdf function, verb, operator, built-in, or custom helper (decision 0100). */
export interface FunctionDoc {
  readonly name: string;
  readonly category: FunctionCategory;
  readonly summary: string;
  readonly signature: string;
  readonly example?: string;
}

/** Caller-supplied explanation for a custom or workspace function (plain string summary or full descriptor). */
export type CustomFunctionDoc =
  | string
  | {
      readonly summary: string;
      readonly signature?: string;
      readonly example?: string;
      readonly category?: FunctionCategory;
    };

/** Map of custom function names to plain-English explanations, merged optionally into `chdf/guide` outputs. */
export type CustomDocs = Readonly<Record<string, CustomFunctionDoc>>;

/** Options accepted by `guide(options)` in `chdf/guide` (decision 0100). */
export interface GuideOptions {
  /** Optional additional or overriding plain-English explanations for workspace or custom `pipe()` helpers. */
  readonly extra?: CustomDocs;
}

/**
 * `chdf/guide` (§3.2, decisions 0022, 0100): not exported from core `chdf`, so the core carries
 * zero guide prose. Returns the complete DSL reference with plain-English explanations for every
 * constructor, verb, terminal, operator, built-in, toolkit helper, law, rule, and error code.
 */
export declare function guide(options?: GuideOptions): string;

/**
 * `chdf/guide` (decision 0100): structured, frozen catalog of plain-English explanations for every
 * chdf function, verb, terminal, operator, built-in, and helper, optionally merged with custom `extra` docs.
 */
export declare function functionDocs(extra?: CustomDocs): readonly FunctionDoc[];

/**
 * `chdf/guide` (decision 0100): look up plain-English explanation(s) by bare name (`"wavg"`, `"filter"`,
 * `"dt.floor"`, `"createModel"`) or qualified name (`"Frame.filter"`, `"r.wavg"`, `"ts.rollingStats"`).
 */
export declare function lookupDoc(name: string, extra?: CustomDocs): readonly FunctionDoc[];

/**
 * `chdf/guide` (decision 0100): case-insensitive search across function names, categories,
 * plain-English summaries, and signatures.
 */
export declare function searchDocs(query: string, extra?: CustomDocs): readonly FunctionDoc[];

/**
 * `chdf/guide` (decision 0100): formatted plain-English explanation block for a named function
 * (with near-match suggestions when unknown), or the full `guide({ extra })` when `name` is omitted.
 */
export declare function help(name?: string, extra?: CustomDocs): string;

// ============================================================================
// 13. Declarative semantic model (exported from `chdf`, decisions 0082, 0097, 0192)
// ============================================================================

/** A single JSON Schema object node emitted by `toJsonSchema()` / `SemanticModel.toJsonSchema()` (decisions 0121, 0176, 0192, 0216). */
export interface JsonSchemaObject {
  readonly $schema?: string;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
  readonly definitions?: Readonly<Record<string, JsonSchema>>;
  readonly $ref?: string;
  readonly description?: string;
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly maxProperties?: number;
  readonly items?: boolean | JsonSchema | readonly JsonSchema[];
  readonly prefixItems?: readonly JsonSchema[];
  readonly additionalItems?: boolean | JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly enum?: readonly unknown[];
  readonly examples?: readonly unknown[];
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly allOf?: readonly JsonSchema[];
  readonly if?: JsonSchema;
  readonly then?: JsonSchema;
  readonly else?: JsonSchema;
}

/** JSON Schema node returned for query parameters and result row columns. */
export type JsonSchema = JsonSchemaObject;

/** Query compilation, sealing, frame, table, or semantic model accepted by `toJsonSchema()` (decision 0176). */
export type JsonSchemaInput =
  | CompiledQuery
  | SealedEntry
  | EndpointSpec
  | AnyFrame
  | AnyTable
  | SemanticModel<any, any>;

/** Options controlling JSON Schema draft, 64-bit integer row encoding, strictness, and `SemanticModel` policy scoping. */
export interface JsonSchemaOptions {
  /** Target JSON Schema dialect (`"2020-12"` default, or `"draft-07"`). */
  readonly draft?: "2020-12" | "draft-07";
  /** Match `toJson(..., { bigintAsString })` for 64/128/256-bit integer row columns (default `"unsafe"`). */
  readonly bigintAsString?: "unsafe" | "always";
  /** Whether object schemas for known parameter/column shapes allow extra properties (default `false`). */
  readonly additionalProperties?: boolean;
  /** Optional `RequestPolicy` constraining `SemanticModel` `AnalyticalRequest` JSON Schemas (decision 0176). */
  readonly policy?: RequestPolicy;
  /** Optional table name (`"db.table"` or `"table"`) to scope a `SemanticModel` JSON Schema to one table (decision 0176). */
  readonly table?: string;
}

/** Deterministic, deeply frozen JSON Schema pair for a query's parameters and result rows. */
export interface QueryJsonSchema {
  readonly $schema: string;
  readonly parameters: JsonSchemaObject;
  readonly row: JsonSchemaObject;
}

/** TypeScript-level equi-join relation declaration for `createModel` / `semanticOverlay` (decisions 0082, 0250). */
export interface EquiRelationDef {
  readonly kind?: "equi";
  readonly to: string | { readonly database?: string; readonly table: string };
  readonly on: string | readonly string[] | Readonly<Record<string, string>>;
  readonly expect?: "1:1" | "m:1";
  readonly cardinality?: "1:1" | "m:1" | "1:m" | "m:n";
  readonly how?: "left" | "inner";
}

/** Dual-clock `recordedAt` specification on an `AsofRelationDef` (decision 0176). */
export type AsofRelationRecordedAt =
  | readonly [left: string, right: string]
  | { readonly left: string; readonly right: string; readonly allowExact?: boolean }
  | {
      readonly right: string;
      readonly cutoff?: string | Lit<TTime | TDate> | RequiredPlaceholder | Expr<TTime | TDate, false>;
      readonly allowExact?: boolean;
    };

/** TypeScript-level point-in-time as-of relation declaration for `createModel` / `semanticOverlay` (decisions 0131, 0176). */
export interface AsofRelationDef {
  readonly kind: "asof";
  readonly to: string | { readonly database?: string; readonly table: string };
  readonly on?: string | readonly string[] | Readonly<Record<string, string>>;
  readonly time: readonly [left: string, right: string];
  readonly direction?: "backward" | "forward";
  readonly tolerance?: FixedDurationInput;
  readonly allowExact?: boolean;
  readonly how?: "left" | "inner";
  readonly tieBreak?: "unique" | string | readonly string[];
  /** Dual-clock system-recording guard forwarded to `asofJoin()` (decision 0176). */
  readonly recordedAt?: AsofRelationRecordedAt;
}

/** TypeScript-level relation declaration for `createModel` / `semanticOverlay`. */
export type RelationDef = EquiRelationDef | AsofRelationDef;

/** Row namespace inside `createModel()` callbacks: own typed columns plus dotted relation paths (e.g. `r["fx.usd_per_ccy"]`). */
export type ModelRowOf<S extends Schema> = RowOf<S> & { readonly [dotted: `${string}.${string}`]: any };

/** Row namespace inside derived measure callbacks `expr: (m) => ...`, statically typed with sibling measure names & dtypes when known (decision 0192). */
export type DerivedMeasureRow<M extends string = string, MT extends Schema = {}> =
  [M] extends [never]
    ? Readonly<Record<string, any>>
    : string extends M
      ? Readonly<Record<string, any>>
      : { readonly [K in M]: K extends keyof MT ? Expr<MT[K]["dtype"], MT[K]["nullable"]> : Expr<TAny, boolean> };

/** Base aggregate expression accepted in `TableSemanticDef.measures` (decision 0192). */
export type BaseMeasureExpr<S extends Schema = Schema> =
  | AggValue
  | FormulaValue
  | ((r: ModelRowOf<S>) => AggValue | FormulaValue);

/** Structured measure declaration in `createModel()` (base aggregate with metadata/role, or post-aggregation derived measure-over-measure, decisions 0137, 0192). */
export type MeasureDef<S extends Schema = Schema, M extends string = string, MT extends Schema = {}> =
  | {
      readonly kind?: "base";
      readonly expr: BaseMeasureExpr<S>;
      readonly description?: string;
      readonly unit?: string;
      readonly role?: Measure;
    }
  | {
      readonly kind: "derived";
      readonly expr: ((m: DerivedMeasureRow<M, MT>) => RowValue) | FormulaValue;
      readonly description?: string;
      readonly unit?: string;
      readonly role?: Measure;
    };

/** Record of bare aggregate expressions, per-measure callbacks, and/or structured `MeasureDef` declarations. */
export type MeasureDefRecord<S extends Schema = Schema, M extends string = string, MT extends Schema = {}> = {
  readonly [name: string]: BaseMeasureExpr<S> | MeasureDef<S, M, MT>;
};

/** Bare row expression, column/relation path name, or per-dimension callback accepted in `TableSemanticDef.dimensions` (decision 0192). */
export type DimensionExpr<S extends Schema = Schema> =
  | RowValue
  | (keyof S & string)
  | `${string}.${string}`
  | ((r: ModelRowOf<S>) => RowValue);

/** Dimension declaration: bare `DimensionExpr` or structured `{ expr, description }` object (decision 0192). */
export type DimensionDef<S extends Schema = Schema> =
  | DimensionExpr<S>
  | { readonly expr: DimensionExpr<S>; readonly description?: string };

/** Record of dimension expressions, column names, callbacks, and/or `{ expr, description }` definitions. */
export type DimensionDefRecord<S extends Schema = Schema> = { readonly [name: string]: DimensionDef<S> };

/** Per-table semantic declarations supplied inline in TypeScript (decisions 0082, 0131, 0192). */
export interface TableSemanticDef<S extends Schema = Schema, M extends string = string, MT extends Schema = {}> {
  readonly measures?: ((r: ModelRowOf<S>) => MeasureDefRecord<S, M, MT>) | MeasureDefRecord<S, M, MT>;
  readonly dimensions?: ((r: ModelRowOf<S>) => DimensionDefRecord<S>) | DimensionDefRecord<S>;
  readonly relations?: Readonly<Record<string, RelationDef>>;
  /** Columns known unique on this table, constrained to `keyof S & string`, establishing §8.4 uniqueness for m:1 relation joins. */
  readonly unique?: readonly ((keyof S & string) | readonly (keyof S & string)[])[];
  /** Optional table-level roles (e.g. `macro.balanceSheetRoles(...)`, `macro.vintageRoles(...)`), applied via `withRoles()` and serialized in `toOverlay()` (decision 0131). */
  readonly roles?: ScopedRoles<keyof S & string>;
}

/** Static shape emitted by `chdf pull` (`typesOf`) or inferred from inline `createModel()` overlays (decisions 0082, 0192). */
export type SemanticCatalogTypes = {
  readonly [database: string]: {
    readonly [table: string]: {
      readonly entityKeys?: string;
      readonly measures?: string;
      readonly dimensions?: string;
      readonly relations?: Readonly<Record<string, string>>;
      readonly measureTypes?: Schema;
      readonly dimensionTypes?: Schema;
    };
  };
};

type ExactSchemaField<T, K extends string> =
  K extends keyof T
    ? (NonNullable<T[K]> extends infer S extends Schema ? (string extends keyof S ? {} : S) : {})
    : {};
type ExactRelField<T> =
  "relations" extends keyof T
    ? (NonNullable<T["relations"]> extends infer R extends Readonly<Record<string, string>> ? (string extends keyof R ? {} : R) : {})
    : {};

type TableMeasures<Sem, DB extends PropertyKey, T extends PropertyKey> =
  DB extends keyof Sem ? (T extends keyof Sem[DB] ? ("measures" extends keyof Sem[DB][T] ? (NonNullable<Sem[DB][T]["measures"]> extends infer M extends string ? M : string) : string) : string) : string;
type TableDimensions<Sem, DB extends PropertyKey, T extends PropertyKey> =
  DB extends keyof Sem ? (T extends keyof Sem[DB] ? ("dimensions" extends keyof Sem[DB][T] ? (NonNullable<Sem[DB][T]["dimensions"]> extends infer D extends string ? D : string) : string) : string) : string;
type TableMeasureTypes<Sem, DB extends PropertyKey, T extends PropertyKey> =
  DB extends keyof Sem ? (T extends keyof Sem[DB] ? ExactSchemaField<Sem[DB][T], "measureTypes"> : {}) : {};
type TableDimensionTypes<Sem, DB extends PropertyKey, T extends PropertyKey> =
  DB extends keyof Sem ? (T extends keyof Sem[DB] ? ExactSchemaField<Sem[DB][T], "dimensionTypes"> : {}) : {};
type TableRelations<Sem, DB extends PropertyKey, T extends PropertyKey> =
  [SemanticCatalogTypes] extends [Sem]
    ? string
    : DB extends keyof Sem
      ? (T extends keyof Sem[DB] ? keyof ExactRelField<Sem[DB][T]> & string : string)
      : string;

/** Inline semantic overlay keyed by two-level `database -> table` (`{ [db]: { [table]: TableSemanticDef } }`). */
export type ModelOverlay<C extends CatalogTypes = CatalogTypes, Sem = SemanticCatalogTypes> = {
  readonly [DB in keyof C]?: {
    readonly [T in keyof C[DB]]?: TableSemanticDef<C[DB][T], TableMeasures<Sem, DB, T>, TableMeasureTypes<Sem, DB, T>>;
  };
};

/** Inclusive bounded time range on a table's `eventTime` (or `on`) column (decision 0137). */
export interface TimeRange {
  readonly from: string;
  readonly to: string;
}

/** Period-over-period comparison specification on a time-bucketed `summarize()` / `AnalyticalRequest` (decision 0137). */
export interface CompareSpec {
  readonly shift: DurationInput;
  /** Suffix for prior-period measure columns (default `"_prev"`); delta and percentage columns are `<m>_delta` and Float64 `<m>_pct`. */
  readonly suffix?: string;
}

/** Closed operator set for validated JSON analytical requests (L8, L11; decision 0176). */
export type WhereOp =
  | "eq"
  | "ne"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "in"
  | "notIn"
  | "isNull"
  | "notNull"
  | "contains"
  | "icontains"
  | "startsWith"
  | "endsWith"
  | "matches"
  | "like"
  | "ilike"
  | "between";

/** One validated filter clause of an `AnalyticalRequest`. */
export interface WhereClause {
  readonly col: string;
  readonly op: WhereOp;
  readonly value?: unknown;
  readonly values?: readonly unknown[];
  readonly low?: unknown;
  readonly high?: unknown;
}

/** Boolean filter tree (`and` / `or` / `not`) or leaf `WhereClause` for `where` and `having` (L8, L11; decision 0137). */
export type WhereExpr =
  | WhereClause
  | { readonly and: readonly WhereExpr[] }
  | { readonly or: readonly WhereExpr[] }
  | { readonly not: WhereExpr };

/** Shorthand equality-map filter for `AnalyticalRequest.where`: scalar -> `eq`, array -> `in`, `null` -> `isNull` (decision 0192). */
export type WhereEqualityMap = Readonly<Record<string, unknown>>;

export type RequestFilter = WhereClause;
export type RequestFilterExpr = WhereExpr;

/** Row namespace inside `having` callbacks: declared measure names (with static dtypes when known) plus arbitrary post-aggregation measure names. */
export type HavingRow<M extends string = string, MT extends Schema = {}> =
  [M] extends [never]
    ? Readonly<Record<string, any>>
    : string extends M
      ? Readonly<Record<string, any>>
      : { readonly [K in M]: K extends keyof MT ? Expr<MT[K]["dtype"], MT[K]["nullable"]> : Expr<TAny, boolean> } & Readonly<Record<string, any>>;

/** System-recording cutoff value for dual-clock `summarize()` / `rollup()` as-of joins (decision 0176). */
export type RecordedAtCutoff = string | Lit<TTime | TDate> | RequiredPlaceholder | Expr<TTime | TDate, false>;

/** Declarative summary specification (§4.3, decisions 0082, 0137, 0176, 0192). Expands to core plan nodes (§3.1 rule 7). */
export interface SummarizeSpec<
  S extends Schema = Schema,
  M extends string = string,
  D extends string = string,
  MT extends Schema = {},
> {
  readonly by?: (keyof S & string) | D | (string & {}) | readonly ((keyof S & string) | D | (string & {}) | Readonly<Record<string, RowValue>>)[];
  readonly measures: readonly (M | AggRecord)[] | AggRecord;
  readonly where?: Predicate<S> | WhereExpr | Readonly<Record<string, unknown>> | readonly (Predicate<S> | WhereExpr | Readonly<Record<string, unknown>>)[];
  readonly having?:
    | ((r: HavingRow<M, MT>) => PredicateValue | readonly PredicateValue[])
    | PredicateValue
    | WhereExpr
    | readonly (((r: HavingRow<M, MT>) => PredicateValue | readonly PredicateValue[]) | PredicateValue | WhereExpr)[];
  readonly last?: FixedDurationInput;
  readonly timeRange?: TimeRange;
  readonly every?: DurationInput;
  readonly on?: string;
  readonly tz?: string;
  /** Dual-clock system-recording cutoff forwarded to joined as-of relations (single cutoff or per-relation map, decision 0176). */
  readonly recordedAt?: RecordedAtCutoff | Readonly<Record<string, RecordedAtCutoff>>;
  readonly orderBy?: OrderSpec | ((r: RowOf<Schema>) => SortItem<Schema> | readonly SortItem<Schema>[]);
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string | Readonly<Record<string, BindValue>>;
  readonly totals?: boolean;
  readonly compare?: CompareSpec;
}

/** Role-driven roll-up specification (§4.3, §8.1, decisions 0082, 0137, 0176, 0192). */
export interface RollupSpec<S extends Schema = Schema, D extends string = string> {
  readonly by?: (keyof S & string) | D | (string & {}) | readonly ((keyof S & string) | D | (string & {}) | Readonly<Record<string, RowValue>>)[];
  readonly every?: DurationInput;
  readonly on?: string;
  readonly tz?: string;
  readonly where?: Predicate<S> | WhereExpr | Readonly<Record<string, unknown>> | readonly (Predicate<S> | WhereExpr | Readonly<Record<string, unknown>>)[];
  readonly having?:
    | ((r: HavingRow) => PredicateValue | readonly PredicateValue[])
    | PredicateValue
    | WhereExpr
    | readonly (((r: HavingRow) => PredicateValue | readonly PredicateValue[]) | PredicateValue | WhereExpr)[];
  readonly last?: FixedDurationInput;
  readonly timeRange?: TimeRange;
  /** Dual-clock system-recording cutoff forwarded to joined as-of relations (single cutoff or per-relation map, decision 0176). */
  readonly recordedAt?: RecordedAtCutoff | Readonly<Record<string, RecordedAtCutoff>>;
  /** Optional subset of measure columns to roll up; any listed column lacking a measure role is `E-ROLE`. */
  readonly columns?: readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec | ((r: RowOf<Schema>) => SortItem<Schema> | readonly SortItem<Schema>[]);
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string | Readonly<Record<string, BindValue>>;
  readonly totals?: boolean;
  readonly compare?: CompareSpec;
}

/** JSON analytical request for UI controls, AI agents, and M4 sealing (L8, L11; decisions 0137, 0176, 0192). Accepts `WhereExpr[]` or equality-map shorthand in `where`. */
export interface AnalyticalRequest {
  readonly from: string;
  /** Governed drill-through / detail projection columns (mutually exclusive with `measures` and `rollup`, decision 0176). */
  readonly select?: readonly string[];
  readonly by?: readonly string[];
  readonly measures?: readonly string[];
  readonly rollup?: boolean | readonly string[];
  readonly where?: readonly WhereExpr[] | WhereEqualityMap;
  readonly having?: readonly WhereExpr[];
  readonly last?: string;
  readonly timeRange?: TimeRange;
  readonly every?: string;
  readonly on?: string;
  readonly tz?: string;
  /** Dual-clock system-recording cutoff (ISO timestamp string or per-relation map) forwarded to joined as-of relations (decision 0176). */
  readonly recordedAt?: string | Readonly<Record<string, string>>;
  readonly orderBy?: readonly (
    | string
    | { readonly by: string; readonly dir?: "asc" | "desc"; readonly nulls?: "first" | "last" }
  )[];
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string | Readonly<Record<string, BindValue>>;
  readonly totals?: boolean;
  readonly compare?: { readonly shift: string; readonly suffix?: string };
}

/** Canonical validated `AnalyticalRequest` returned by `validateRequest()` / `safeValidateRequest()`, with `where` normalized to `readonly WhereExpr[]` (decision 0192). */
export type ValidatedAnalyticalRequest = AnalyticalRequest & {
  readonly where?: readonly WhereExpr[];
};

/** One structured validation issue returned by `safeValidateRequest()` (L8, L11; decisions 0192, 0226). */
export interface ValidationIssue {
  /** Dot/bracket path locating the failing field (e.g. `"from"`, `"measures[1]"`, `"where.region"`, `"limit"`). */
  readonly path: string;
  /** chdf error code (`"E-IR"`, `"E-NAME"`, `"E-TYPE"`, `"E-BUDGET"`, `"E-ROLE"`, etc.). */
  readonly code: ErrorCode;
  /** Concise human-readable error detail without code prefix or duplicated suggestion text. */
  readonly message: string;
  /** Optional corrective suggestion (e.g. near-match column or measure name). */
  readonly suggestion?: string;
}

/** Non-throwing discriminated result of `safeValidateRequest()` (L8, L11; decision 0192). */
export type SafeValidateResult =
  | { readonly ok: true; readonly value: ValidatedAnalyticalRequest }
  | { readonly ok: false; readonly errors: readonly ValidationIssue[] };

/** Least-authority allow-list, tenant RLS, and complexity caps for `validateRequest` / `safeValidateRequest` / `fromRequest` (L11; decision 0137). */
export interface RequestPolicy {
  readonly allowTables?: readonly string[];
  readonly allowMeasures?: readonly string[];
  readonly allowDimensions?: readonly string[];
  /** Split dimension allow-list for `where` filters (ANDed with `allowDimensions` when both are set). */
  readonly allowFilterDimensions?: readonly string[];
  /** Split dimension allow-list for `by` grouping (ANDed with `allowDimensions` when both are set). */
  readonly allowGroupDimensions?: readonly string[];
  readonly allowRelations?: readonly string[];
  /** Mandatory server-injected RLS predicates applied as top-level AND before user `where` (flat or per-table map). */
  readonly requiredFilters?: readonly WhereExpr[] | Readonly<Record<string, readonly WhereExpr[]>>;
  /** Require every request to bound its `eventTime` / `on` column (via `last`, `timeRange`, or top-level `where`). */
  readonly requireTimeRange?: boolean;
  /** Maximum permitted time window span for bounded requests. */
  readonly maxWindow?: FixedDurationInput;
  readonly maxLimit?: number;
  readonly maxGroupBy?: number;
  readonly maxHops?: number;
  readonly maxWhereClauses?: number;
}

/** Per-column metadata surfaced by `SemanticModel.describe()` for UI controls, AI agents, and JSON Schema generation (decisions 0176, 0226). */
export interface ModelColumnDescription {
  readonly name: string;
  readonly typeText?: string;
  /** Parsed structured ClickHouse data type (matching `FieldInfo.dtype`, decision 0226). */
  readonly dtype?: ChDtype;
  readonly nullable?: boolean;
  readonly roles?: readonly FieldRole[];
  /** Structured measure role (`additive`, `ratio`, `snapshot`, `nonAdditive`) when declared on the column (decision 0226). */
  readonly measureRole?: Measure;
  readonly domain?: Domain;
  readonly comment?: string;
  readonly identifierScheme?: string;
}

/** Discovery summary of a semantic model for UI controls and AI agents (decisions 0176, 0226). */
export interface ModelDescription {
  readonly tables: readonly {
    readonly database: string;
    readonly table: string;
    readonly columns: readonly string[];
    readonly columnMeta?: readonly ModelColumnDescription[];
    /** Table-level semantic roles (`eventTime`, `knownAt`, `recordedAt`, `entityKeys`, `measures`, etc.) when non-empty (decision 0226). */
    readonly roles?: Roles;
    readonly isView?: boolean;
    readonly viewKind?: ViewKind;
    readonly rmvSourceView?: RmvSourceInfo;
    readonly measures: readonly {
      readonly name: string;
      readonly kind?: "base" | "derived";
      readonly typeText?: string;
      readonly dtype?: ChDtype;
      readonly nullable?: boolean;
      readonly description?: string;
      readonly unit?: string;
      readonly role?: Measure;
    }[];
    readonly dimensions: readonly {
      readonly name: string;
      readonly typeText?: string;
      readonly dtype?: ChDtype;
      readonly nullable?: boolean;
      readonly description?: string;
    }[];
    readonly relations: readonly {
      readonly name: string;
      readonly to: string;
      readonly kind?: "equi" | "asof";
      readonly expect?: "1:1" | "m:1";
      readonly cardinality?: "1:1" | "m:1" | "1:m" | "m:n";
    }[];
  }[];
}

type SumByKey<B> =
  B extends string ? B
  : B extends readonly (infer I)[]
    ? (I extends string ? I : I extends Readonly<Record<string, RowValue>> ? keyof I & string : never)
    : never;

type SumByRec<B> =
  B extends readonly (infer I)[]
    ? ([Extract<I, Readonly<Record<string, RowValue>>>] extends [never] ? {} : Extract<I, Readonly<Record<string, RowValue>>>)
    : {};

type SumMeasureStrKeys<Ms> = Ms extends readonly (infer I)[] ? Extract<I, string> : never;
type SumMeasureRec<Ms> = Ms extends AggRecord ? Ms : Ms extends readonly (infer I)[] ? Extract<I, AggRecord> : never;
type SumRecKeys<R> = [R] extends [never] ? never : keyof R & string;
type SumOnKey<Spec> = Spec extends { readonly every: DurationInput; readonly on: infer On extends string } ? On : never;

type SumHasDynamic<Spec> =
  Spec extends { readonly compare: CompareSpec } ? true
  : Spec extends { readonly every: DurationInput }
    ? (Spec extends { readonly on: infer On extends string } ? (string extends On ? true : false) : true)
    : false;

type SumByRecVal<ByRec, K extends string> =
  ByRec extends unknown ? (K extends keyof ByRec ? ByRec[K] : never) : never;

type SumDimCol<S extends Schema, DT extends Schema, RCols extends Schema, ByRec, K extends string, Tot extends boolean> =
  [SumByRecVal<ByRec, K>] extends [never]
    ? (K extends keyof S
        ? (Tot extends true ? ColType<S[K]["dtype"], true> : S[K])
        : K extends keyof DT
          ? (Tot extends true ? ColType<DT[K]["dtype"], true> : DT[K])
          : K extends keyof RCols
            ? (Tot extends true ? ColType<RCols[K]["dtype"], true> : RCols[K])
            : ColType<TAny, boolean>)
    : (SumByRecVal<ByRec, K> extends Typed<Kind, infer T, infer N> ? ColType<T, Tot extends true ? true : N> : ColType<TAny, boolean>);

type SumKnownCols<
  S extends Schema,
  ByK extends string,
  ByRec,
  StrK extends string,
  Rec,
  RecK extends string,
  OnK extends string,
  Tot extends boolean,
  MT extends Schema,
  DT extends Schema,
  RCols extends Schema,
> = {
  readonly [K in ByK | StrK | RecK | OnK]: K extends RecK
    ? (Rec[K & keyof Rec] extends Typed<Kind, infer T, infer N> ? ColType<T, N> : ColType<TAny, boolean>)
    : K extends StrK
      ? (K extends keyof MT ? MT[K] : ColType<TAny, boolean>)
      : K extends ByK | OnK
        ? SumDimCol<S, DT, RCols, ByRec, K, Tot>
        : ColType<TAny, boolean>;
};

/** Static output schema preserved by `summarize()` when `by` and `measures` are literal keys/records; preserves declared measure & dimension dtypes (decisions 0137, 0192). */
export type SummarizedSchema<
  S extends Schema,
  Spec extends SummarizeSpec<any, any, any, any>,
  MT extends Schema = {},
  DT extends Schema = {},
  RCols extends Schema = {},
> =
  string extends SumByKey<Spec["by"]> | SumMeasureStrKeys<Spec["measures"]> | SumOnKey<Spec> | SumRecKeys<SumMeasureRec<Spec["measures"]>>
    ? Schema
    : SumHasDynamic<Spec> extends true
      ? SumKnownCols<S, SumByKey<Spec["by"]>, SumByRec<Spec["by"]>, SumMeasureStrKeys<Spec["measures"]>, SumMeasureRec<Spec["measures"]>, SumRecKeys<SumMeasureRec<Spec["measures"]>>, SumOnKey<Spec>, Spec["totals"] extends true ? true : false, MT, DT, RCols> & DynamicSchema
      : SumKnownCols<S, SumByKey<Spec["by"]>, SumByRec<Spec["by"]>, SumMeasureStrKeys<Spec["measures"]>, SumMeasureRec<Spec["measures"]>, SumRecKeys<SumMeasureRec<Spec["measures"]>>, SumOnKey<Spec>, Spec["totals"] extends true ? true : false, MT, DT, RCols>;

type RollupColsKey<Spec> =
  Spec extends { readonly columns: readonly (infer C extends string)[] } ? C : never;

type RollupHasExactCols<Spec> =
  Spec extends { readonly columns: readonly (infer C extends string)[] }
    ? (string extends C ? false : [C] extends [never] ? false : true)
    : false;

type RollupKnownCols<
  S extends Schema,
  ByK extends string,
  ByRec,
  ColK extends string,
  OnK extends string,
  Tot extends boolean,
  DT extends Schema,
  RCols extends Schema,
> = {
  readonly [K in ByK | ColK | OnK]: K extends ColK
    ? ColType<TAny, boolean>
    : SumDimCol<S, DT, RCols, ByRec, K, Tot>;
};

/** Static output schema preserved by `rollup()` (decision 0192): preserves `by`/`on` dtypes and literal `columns`, widening with `DynamicSchema` when roles pick columns at runtime. */
export type RollupSchema<
  S extends Schema,
  Spec extends RollupSpec<any, any> | undefined = undefined,
  DT extends Schema = {},
  RCols extends Schema = {},
> =
  Spec extends RollupSpec<any, any>
    ? (string extends SumByKey<Spec["by"]> | RollupColsKey<Spec> | SumOnKey<Spec>
        ? Schema
        : [SumByKey<Spec["by"]> | RollupColsKey<Spec> | SumOnKey<Spec>] extends [never]
          ? Schema
          : RollupHasExactCols<Spec> extends true
            ? (SumHasDynamic<Spec> extends true
                ? RollupKnownCols<S, SumByKey<Spec["by"]>, SumByRec<Spec["by"]>, RollupColsKey<Spec>, SumOnKey<Spec>, Spec["totals"] extends true ? true : false, DT, RCols> & DynamicSchema
                : RollupKnownCols<S, SumByKey<Spec["by"]>, SumByRec<Spec["by"]>, RollupColsKey<Spec>, SumOnKey<Spec>, Spec["totals"] extends true ? true : false, DT, RCols>)
            : RollupKnownCols<S, SumByKey<Spec["by"]>, SumByRec<Spec["by"]>, RollupColsKey<Spec>, SumOnKey<Spec>, Spec["totals"] extends true ? true : false, DT, RCols> & DynamicSchema)
    : Schema;

type SemanticDottedKey<RCols extends Schema, Rel extends string> =
  string extends Rel
    ? `${string}.${string}`
    : (keyof RCols & string) | ([Rel] extends [never] ? never : `${Rel}.${string}.${string}`);

/** Column, declared dimension, or dotted relation path accepted by `SemanticTable.select()` (decision 0192). */
export type SemanticSelectKey<S extends Schema, D extends string = string, RCols extends Schema = {}, Rel extends string = string> =
  | (keyof S & string)
  | D
  | SemanticDottedKey<RCols, Rel>;

type SemanticColType<S extends Schema, DT extends Schema, RCols extends Schema, K extends string> =
  K extends keyof S ? S[K]
  : K extends keyof DT ? DT[K]
  : K extends keyof RCols ? RCols[K]
  : ColType<TAny, boolean>;

/** Record-shorthand projection/rename for `SemanticTable.select({ alias: "col" | "rel.col" | expr })` (decision 0192). */
export type SemanticSelectRecord<S extends Schema, D extends string = string, RCols extends Schema = {}, Rel extends string = string> = {
  readonly [name: string]: SemanticSelectKey<S, D, RCols, Rel> | RowValue;
};

/** Output schema of record-shorthand `SemanticTable.select(spec)`. */
export type SemanticSelectRecordSchema<
  S extends Schema,
  DT extends Schema,
  RCols extends Schema,
  R extends SemanticSelectRecord<S, any, RCols, any>,
> = {
  readonly [K in keyof R]: R[K] extends string
    ? SemanticColType<S, DT, RCols, R[K]>
    : R[K] extends Typed<Kind, infer T, infer N>
      ? ColType<T, N>
      : never;
};

/** Row namespace inside `SemanticTable.select((r) => ...)` callbacks: own columns, declared dimensions, 1-hop relation columns, and multi-hop dotted paths (decision 0192). */
export type SemanticRowOf<S extends Schema, DT extends Schema = {}, RCols extends Schema = {}> =
  RowOf<S & DT & RCols> & { readonly [dotted: `${string}.${string}`]: any };

/** Pre-projection filter, dual-clock cutoff, and post-projection sort/limit options for `SemanticTable.select()` (§4.3, decision 0226). */
export interface SemanticSelectOptions<
  S extends Schema = Schema,
  DT extends Schema = {},
  RCols extends Schema = {},
> {
  readonly where?:
    | PredicateValue
    | WhereExpr
    | Readonly<Record<string, unknown>>
    | ((r: SemanticRowOf<S, DT, RCols>) => PredicateValue | readonly PredicateValue[])
    | readonly (
        | PredicateValue
        | WhereExpr
        | Readonly<Record<string, unknown>>
        | ((r: SemanticRowOf<S, DT, RCols>) => PredicateValue | readonly PredicateValue[])
      )[];
  /** Dual-clock system-recording cutoff forwarded to joined as-of relations (single cutoff or per-relation map). */
  readonly recordedAt?: RecordedAtCutoff | Readonly<Record<string, RecordedAtCutoff>>;
  readonly orderBy?: OrderSpec | ((r: RowOf<Schema>) => SortItem<Schema> | readonly SortItem<Schema>[]);
  readonly limit?: number;
}

/** One table on a `SemanticModel`, carrying its underlying `Frame` and declarative verbs (decisions 0082, 0192, 0226). */
export interface SemanticTable<
  S extends Schema = Schema,
  M extends string = string,
  D extends string = string,
  MT extends Schema = {},
  DT extends Schema = {},
  RCols extends Schema = {},
  Rel extends string = string,
> {
  readonly database: string;
  readonly table: string;
  readonly frame: Frame<S>;
  readonly measures: readonly M[];
  readonly dimensions: readonly D[];
  readonly relations: readonly Rel[];
  /** Typed drill-through projection with automatic relation expansion and optional pre/post clauses (§4.3, §8.4, decisions 0192, 0226). */
  select<const K extends SemanticSelectKey<S, D, RCols, Rel>>(
    names: readonly [K, ...K[]],
    options?: SemanticSelectOptions<S, DT, RCols>,
  ): Frame<{
    readonly [P in K]: SemanticColType<S, DT, RCols, P>;
  }>;
  select<const K extends SemanticSelectKey<S, D, RCols, Rel>>(...names: readonly [K, ...K[]]): Frame<{
    readonly [P in K]: SemanticColType<S, DT, RCols, P>;
  }>;
  select<const K extends SemanticSelectKey<S, D, RCols, Rel>>(
    ...args: readonly [K, ...K[], SemanticSelectOptions<S, DT, RCols>]
  ): Frame<{
    readonly [P in K]: SemanticColType<S, DT, RCols, P>;
  }>;
  select<R extends SemanticSelectRecord<S, D, RCols, Rel>>(
    spec: R,
    options?: SemanticSelectOptions<S, DT, RCols>,
  ): Frame<SemanticSelectRecordSchema<S, DT, RCols, R>>;
  select<R extends ExprRecord>(
    fn: (r: SemanticRowOf<S, DT, RCols>) => R,
    options?: SemanticSelectOptions<S, DT, RCols>,
  ): Frame<SchemaOf<R>>;
  summarize<const Spec extends SummarizeSpec<S, M, D, MT>>(spec: Spec): Frame<SummarizedSchema<S, Spec, MT, DT, RCols>>;
  rollup<const Spec extends RollupSpec<S, D> | undefined = undefined>(spec?: Spec): Frame<RollupSchema<S, Spec, DT, RCols>>;
}

type RelTargetSchema<C extends CatalogTypes, Target extends string, DefaultDB extends PropertyKey> =
  Target extends `${infer TDB}.${infer TT}`
    ? (TDB extends keyof C ? (TT extends keyof C[TDB] ? C[TDB][TT] : {}) : {})
    : (DefaultDB extends keyof C ? (Target extends keyof C[DefaultDB] ? C[DefaultDB][Target] : {}) : {});

type RelTargetDims<Sem, Target extends string, DefaultDB extends PropertyKey> =
  Target extends `${infer TDB}.${infer TT}`
    ? TableDimensionTypes<Sem, TDB, TT>
    : TableDimensionTypes<Sem, DefaultDB, Target>;

type RelColsForOne<C extends CatalogTypes, Sem, DefaultDB extends PropertyKey, RelName extends string, Target extends string> =
  (RelTargetSchema<C, Target, DefaultDB> & RelTargetDims<Sem, Target, DefaultDB>) extends infer TS extends Schema
    ? { readonly [K in keyof TS & string as `${RelName}.${K}`]: OuterCol<TS[K]> }
    : {};

type SemUnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (k: infer I extends Schema) => void ? I : {};

type RelColsOf<C extends CatalogTypes, Sem, DB extends PropertyKey, T extends PropertyKey> =
  [SemanticCatalogTypes] extends [Sem]
    ? {}
    : DB extends keyof Sem
      ? T extends keyof Sem[DB]
        ? ExactRelField<Sem[DB][T]> extends infer Rels extends Readonly<Record<string, string>>
          ? ([keyof Rels & string] extends [never]
              ? {}
              : SemUnionToIntersection<{
                  [RN in keyof Rels & string]: RelColsForOne<C, Sem, DB, RN, Rels[RN]>;
                }[keyof Rels & string]>)
          : {}
        : {}
      : {};

type ModelTableKey<C extends CatalogTypes> = {
  readonly [DB in keyof C & string]: `${DB}.${keyof C[DB] & string}` | (keyof C[DB] & string);
}[keyof C & string];

type ResolveModelTableDb<C extends CatalogTypes, T extends string> =
  T extends `${infer DB}.${infer Tbl}`
    ? (DB extends keyof C ? (Tbl extends keyof C[DB] ? DB : string) : string)
    : { readonly [DB in keyof C & string]: T extends keyof C[DB] ? DB : never }[keyof C & string];

type ResolveModelTableName<T extends string> =
  T extends `${string}.${infer Tbl}` ? Tbl : T;

type DerivedMeasureEntry =
  | RowValue
  | {
      readonly expr: RowValue;
      readonly description?: string;
      readonly unit?: string;
      readonly role?: Measure;
    };

type DerivedMeasureRecord = Readonly<Record<string, DerivedMeasureEntry>>;

type DerivedOverlaySem<DB extends string, Tbl extends string, R extends DerivedMeasureRecord> = {
  readonly [D in DB]: {
    readonly [T in Tbl]: {
      readonly measures: string extends keyof R ? string : keyof R & string;
      readonly measureTypes: string extends keyof R
        ? {}
        : { readonly [K in keyof R & string]: InferMeasureEntryCol<R[K]> };
    };
  };
};

/** A semantic model over a `Catalog` (exported from `chdf`, decisions 0082, 0097, 0192). */
export interface SemanticModel<C extends CatalogTypes = CatalogTypes, Sem = SemanticCatalogTypes> {
  readonly db: {
    readonly [DB in keyof C]: {
      readonly [T in keyof C[DB]]: SemanticTable<
        C[DB][T],
        TableMeasures<Sem, DB, T>,
        TableDimensions<Sem, DB, T>,
        TableMeasureTypes<Sem, DB, T>,
        TableDimensionTypes<Sem, DB, T>,
        RelColsOf<C, Sem, DB, T>,
        TableRelations<Sem, DB, T>
      >;
    };
  };
  /** Layer derived measure-over-measure formulas onto `table` with typed sibling accessors, returning a new immutable `SemanticModel` (L1, L2, decision 0233). */
  withDerivedMeasures<
    const T extends ModelTableKey<C>,
    const R extends DerivedMeasureRecord,
  >(
    table: T,
    build: (
      m: DerivedMeasureRow<
        TableMeasures<Sem, ResolveModelTableDb<C, T>, ResolveModelTableName<T>>,
        TableMeasureTypes<Sem, ResolveModelTableDb<C, T>, ResolveModelTableName<T>>
      >,
    ) => R,
  ): SemanticModel<
    C,
    MergeSemantics<Sem, DerivedOverlaySem<ResolveModelTableDb<C, T>, ResolveModelTableName<T>, R>>
  >;
  summarize(table: string, spec: SummarizeSpec<Schema, string, string>): Frame<Schema>;
  rollup(table: string, spec?: RollupSpec<Schema>): Frame<Schema>;
  request(raw: unknown, policy?: RequestPolicy): Frame<Schema>;
  validateRequest(raw: unknown, policy?: RequestPolicy): ValidatedAnalyticalRequest;
  safeValidateRequest(raw: unknown, policy?: RequestPolicy): SafeValidateResult;
  toJsonSchema(options?: JsonSchemaOptions): QueryJsonSchema;
  /** Zero-dependency Standard Schema v1.1 validator and JSON Schema converter for `AnalyticalRequest` inputs under optional `policy` (L10, L11, ADR 0243). */
  requestSchema(policy?: RequestPolicy): ChdfStandardSchema<AnalyticalRequest, ValidatedAnalyticalRequest>;
  describe(): ModelDescription;
  toOverlay(): readonly TableSemanticsOverlay[];
}

/** Extracts a `CatalogTypes` schema map from a nested record of `Frame` values. */
export type CatalogOfFrames<M extends Readonly<Record<string, Readonly<Record<string, AnyFrame>>>>> = {
  readonly [DB in keyof M]: {
    readonly [T in keyof M[DB]]: M[DB][T] extends Frame<infer S> ? S : Schema;
  };
};

/** TS 5.0-compatible inference barrier so `overlay` does not compete with `source` when inferring `C` or `M` (decision 0098). */
type NoInfer<T> = [T][T extends any ? 0 : never];

type SemIsAny<T> = 0 extends (1 & T) ? true : false;

type InferTypedCol<V> =
  SemIsAny<V> extends true
    ? ColType<TAny, boolean>
    : V extends (...args: any[]) => infer Ret
      ? (SemIsAny<Ret> extends true ? ColType<TAny, boolean> : Ret extends Typed<Kind, infer T, infer N> ? ColType<T, N> : ColType<TAny, boolean>)
      : V extends Typed<Kind, infer T, infer N>
        ? ColType<T, N>
        : ColType<TAny, boolean>;

type InferMeasureEntryCol<V> =
  V extends { readonly expr: infer E } ? InferTypedCol<E> : InferTypedCol<V>;

type InferDimExprCol<S extends Schema, E> =
  E extends keyof S & string
    ? S[E]
    : E extends string
      ? ColType<TAny, boolean>
      : InferTypedCol<E>;

type InferDimEntryCol<S extends Schema, V> =
  V extends { readonly expr: infer E } ? InferDimExprCol<S, E> : InferDimExprCol<S, V>;

type ExtractOverlayRecord<F> = F extends (...args: any[]) => infer R ? R : F;

type InferRelTarget<DB extends PropertyKey, Def> =
  Def extends { readonly to: infer To }
    ? (To extends `${string}.${string}`
        ? To
        : To extends string
          ? `${DB & string}.${To}`
          : To extends { readonly database: infer TDB extends string; readonly table: infer TT extends string }
            ? `${TDB}.${TT}`
            : To extends { readonly table: infer TT extends string }
              ? `${DB & string}.${TT}`
              : string)
    : string;

type InferTableSemantics<DB extends PropertyKey, S extends Schema, TDef> = {
  readonly measures: TDef extends { readonly measures: infer Ms }
    ? (ExtractOverlayRecord<Ms> extends infer R ? (string extends keyof R ? string : keyof R & string) : never)
    : never;
  readonly measureTypes: TDef extends { readonly measures: infer Ms }
    ? (ExtractOverlayRecord<Ms> extends infer R
        ? (string extends keyof R ? {} : { readonly [K in keyof R & string]: InferMeasureEntryCol<R[K]> })
        : {})
    : {};
  readonly dimensions: TDef extends { readonly dimensions: infer Ds }
    ? (ExtractOverlayRecord<Ds> extends infer R ? (string extends keyof R ? string : keyof R & string) : never)
    : never;
  readonly dimensionTypes: TDef extends { readonly dimensions: infer Ds }
    ? (ExtractOverlayRecord<Ds> extends infer R
        ? (string extends keyof R ? {} : { readonly [K in keyof R & string]: InferDimEntryCol<S, R[K]> })
        : {})
    : {};
  readonly relations: TDef extends { readonly relations: infer Rels }
    ? (string extends keyof Rels ? Readonly<Record<string, string>> : { readonly [K in keyof Rels & string]: InferRelTarget<DB, Rels[K]> })
    : {};
};

/** Static `SemanticCatalogTypes` inferred directly from an inline `ModelOverlay` literal (decision 0192). */
export type InferOverlaySemantics<C extends CatalogTypes, O> = {
  readonly [DB in keyof O & keyof C]: {
    readonly [T in keyof O[DB] & keyof C[DB]]: InferTableSemantics<DB, C[DB][T], O[DB][T]>;
  };
};

type ResolveModelSemantics<C extends CatalogTypes, Sem, O> =
  [SemanticCatalogTypes] extends [Sem]
    ? ([ModelOverlay<C, Sem>] extends [O] ? SemanticCatalogTypes : InferOverlaySemantics<C, O>)
    : Sem;

type ExactNameField<T, K extends string> =
  K extends keyof T
    ? (NonNullable<T[K]> extends infer U extends string ? (string extends U ? never : U) : never)
    : never;

type MergeObj<B, O> =
  [keyof O] extends [never] ? B : [keyof B] extends [never] ? O : Omit<B, keyof O> & O;

type MergeTableSem<B, O> = {
  readonly measures: (ExactNameField<B, "measures"> | ExactNameField<O, "measures">) extends infer U extends string
    ? ([U] extends [never] ? string : U)
    : string;
  readonly measureTypes: MergeObj<ExactSchemaField<B, "measureTypes">, ExactSchemaField<O, "measureTypes">>;
  readonly dimensions: (ExactNameField<B, "dimensions"> | ExactNameField<O, "dimensions">) extends infer U extends string
    ? ([U] extends [never] ? string : U)
    : string;
  readonly dimensionTypes: MergeObj<ExactSchemaField<B, "dimensionTypes">, ExactSchemaField<O, "dimensionTypes">>;
  readonly relations: MergeObj<ExactRelField<B>, ExactRelField<O>>;
};

type MergeSemantics<Base, Over> = {
  readonly [DB in keyof Base | keyof Over]: {
    readonly [T in
      | (DB extends keyof Base ? keyof Base[DB] : never)
      | (DB extends keyof Over ? keyof Over[DB] : never)]:
      MergeTableSem<
        DB extends keyof Base ? (T extends keyof Base[DB] ? Base[DB][T] : {}) : {},
        DB extends keyof Over ? (T extends keyof Over[DB] ? Over[DB][T] : {}) : {}
      >;
  };
};

/** Declarative semantic model (§3.2, §4.3; exported from `chdf`, decisions 0082, 0097, 0098, 0192, 0233): build or extend a semantic model over a catalog, single `Frame`, table map, or base `SemanticModel`, inferring `Sem` from inline overlays. */
export declare function createModel<
  C extends CatalogTypes = CatalogTypes,
  Sem extends SemanticCatalogTypes = SemanticCatalogTypes,
  const O extends ModelOverlay<NoInfer<C>, Sem> = ModelOverlay<NoInfer<C>, Sem>,
>(source: Catalog<C, any>, overlay?: O): SemanticModel<C, ResolveModelSemantics<C, Sem, O>>;
export declare function createModel<
  C extends CatalogTypes,
  Sem,
  const O extends ModelOverlay<NoInfer<C>, NoInfer<Sem>> = ModelOverlay<NoInfer<C>, NoInfer<Sem>>,
>(
  source: SemanticModel<C, Sem>,
  overlay?: O,
): SemanticModel<C, [ModelOverlay<C, Sem>] extends [O] ? Sem : MergeSemantics<Sem, InferOverlaySemantics<C, O>>>;
export declare function createModel<
  S extends Schema,
  const Def extends TableSemanticDef<NoInfer<S>> = TableSemanticDef<NoInfer<S>>,
>(
  source: Frame<S, any, any>,
  tableDef?: Def,
): SemanticModel<
  { readonly default: { readonly table: S } },
  [TableSemanticDef<S>] extends [Def]
    ? SemanticCatalogTypes
    : { readonly default: { readonly table: InferTableSemantics<"default", S, Def> } }
>;
export declare function createModel<
  M extends Readonly<Record<string, Readonly<Record<string, AnyFrame>>>>,
  Sem extends SemanticCatalogTypes = SemanticCatalogTypes,
  const O extends ModelOverlay<NoInfer<CatalogOfFrames<M>>, Sem> = ModelOverlay<NoInfer<CatalogOfFrames<M>>, Sem>,
>(source: M, overlay?: O): SemanticModel<CatalogOfFrames<M>, ResolveModelSemantics<CatalogOfFrames<M>, Sem, O>>;

/** Declarative summary (§4.3; exported from `chdf`, decisions 0082, 0097, 0137, 0182, 0192): expand a declarative summary directly or as a pipeable pack function. */
export declare function summarize<S extends Schema, const Spec extends SummarizeSpec<S>>(frame: Frame<S>, spec: Spec): Frame<SummarizedSchema<S, Spec>>;
export declare function summarize<
  S extends Schema,
  M extends string,
  D extends string,
  MT extends Schema,
  DT extends Schema,
  RCols extends Schema,
  Rel extends string,
  const Spec extends SummarizeSpec<S, M, D, MT>,
>(
  table: SemanticTable<S, M, D, MT, DT, RCols, Rel>,
  spec: Spec,
): Frame<SummarizedSchema<S, Spec, MT, DT, RCols>>;
export declare function summarize<S extends Schema, const Spec extends SummarizeSpec<S>>(
  spec: Spec,
): (frame: Frame<S>) => Frame<SummarizedSchema<S, Spec>>;

/** Role-driven roll-up (§4.3, §8.1; exported from `chdf`, decisions 0082, 0097, 0182, 0192): role-driven safe roll-up directly or as a pipeable pack function. */
export declare function rollup<S extends Schema, const Spec extends RollupSpec<S> | undefined = undefined>(
  frame: Frame<S>,
  spec?: Spec,
): Frame<RollupSchema<S, Spec>>;
export declare function rollup<
  S extends Schema,
  M extends string = string,
  D extends string = string,
  MT extends Schema = {},
  DT extends Schema = {},
  RCols extends Schema = {},
  Rel extends string = string,
  const Spec extends RollupSpec<S, D> | undefined = undefined,
>(
  table: SemanticTable<S, M, D, MT, DT, RCols, Rel>,
  spec?: Spec,
): Frame<RollupSchema<S, Spec, DT, RCols>>;
export declare function rollup<S extends Schema, const Spec extends RollupSpec<S> | undefined = undefined>(
  spec?: Spec,
): (frame: Frame<S>) => Frame<RollupSchema<S, Spec>>;

/** Validated analytical request (§4.3, L8, L11; exported from `chdf`, decisions 0082, 0097, 0192): validate an untrusted JSON analytical request against a model. */
export declare function validateRequest(model: SemanticModel<any, any>, raw: unknown, policy?: RequestPolicy): ValidatedAnalyticalRequest;

/** Non-throwing analytical request validator (§4.3, L8, L11; exported from `chdf`, decision 0192): validate an untrusted JSON analytical request and collect all validation issues at once. */
export declare function safeValidateRequest(model: SemanticModel<any, any>, raw: unknown, policy?: RequestPolicy): SafeValidateResult;

/** Validated analytical request (§4.3, L8, L11; exported from `chdf`, decisions 0082, 0097): validate and expand an untrusted JSON analytical request into a core `Frame`. */
export declare function fromRequest(model: SemanticModel<any, any>, raw: unknown, policy?: RequestPolicy): Frame<Schema>;

/** Semantic overlay (§4.3; exported from `chdf`, decisions 0082, 0097, 0098): serialize a TypeScript semantic overlay into snapshot-ready `TableSemanticsOverlay[]`. */
export declare function semanticOverlay<C extends CatalogTypes, Sem extends SemanticCatalogTypes = SemanticCatalogTypes>(
  source: Catalog<C, any>,
  overlay: ModelOverlay<NoInfer<C>, Sem>,
): readonly TableSemanticsOverlay[];
export declare function semanticOverlay<
  M extends Readonly<Record<string, Readonly<Record<string, AnyFrame>>>>,
  Sem extends SemanticCatalogTypes = SemanticCatalogTypes,
>(
  source: M,
  overlay: ModelOverlay<NoInfer<CatalogOfFrames<M>>, Sem>,
): readonly TableSemanticsOverlay[];

/** Strength of the evidence behind one of chdf's own laws (§2, §14). */
export type Evidence = "proof" | "property" | "fixture" | "review";

/** One row of the project's law file. People own these rows; code and checks may be written by anyone. */
export interface ProjectLaw {
  readonly id: string;
  readonly statement: string;
  readonly evidence: Evidence;
  /** The check that provides the evidence. */
  readonly check: string;
}

/** One expected row: canonical text per column, so no float stands between the fixture and the check. */
export type FixtureRow = { readonly [column: string]: CanonicalText | null };

/**
 * A fixture (§14). `expected` is pinned data reviewed by a person. Nothing
 * computes it at run time.
 */
export interface Fixture<Inputs = unknown, Params = unknown> {
  readonly name: string;
  readonly inputs: Inputs;
  readonly cases: readonly {
    readonly name: string;
    readonly params: Params;
    readonly expected: readonly FixtureRow[];
  }[];
}

/**
 * A fixture with two independent implementations. Both are checked against
 * `fixture.cases[].expected`; neither produces it.
 */
export interface FixtureLab<Inputs = unknown, Params = unknown> {
  readonly fixture: Fixture<Inputs, Params>;
  /** A second implementation in exact arithmetic. A test artifact, not shipped. */
  reference(inputs: Inputs, params: Params): readonly FixtureRow[];
  /** The plan under test. */
  plan(params: Params): AnyFrame;
}

// ============================================================================
// 11. Keyset cursor pagination & zero-dep `@chdf/chdf/react` adapters (ADR 0240)
// ============================================================================

/** Lossless scalar value accepted by `encodeCursor()` / returned by `decodeCursor()`. */
export type CursorValue = string | number | bigint | boolean | Date | DecimalValue | InstantValue | DateValue | null;

/** Value accepted per sort key in `.after(cursor)`: literal, `null`, `param()`, or `param.optional()` slot. */
export type CursorSlotValue = CursorValue | Placeholder | Typed<"row", ValidType, boolean>;

/** Plain object mapping sort keys to cursor values or parameter slots for `.after()`. */
export type CursorInput<S extends Schema = DynamicSchema> =
  string extends keyof S
    ? Readonly<Record<string, CursorSlotValue>>
    : { readonly [K in keyof S & string]?: CursorSlotValue };

/** Encode a flat keyset cursor map into a lossless URL-safe base64url token (L5, L10, ADR 0240). */
export declare function encodeCursor(values: Readonly<Record<string, CursorValue>>): string;

/** Decode a base64url cursor token back to a flat plain object with lossless scalar types (L5, L10, L11, ADR 0240). */
export declare function decodeCursor(token: string): Record<string, CursorValue>;

/** Minimal structural runner satisfied by `SealedClient<M>` for `@chdf/chdf/react` (zero React coupling). */
export interface SealedQueryRunner {
  run(
    aliasOrHash: string,
    params?: Readonly<Record<string, BindValue>>,
    options?: ExecOptions,
  ): Promise<Table>;
}

/** Deterministic, JSON-safe query key tuple for TanStack Query v5 and SWR. */
export type SealedQueryKey =
  | readonly ["chdf", "sealed", string]
  | readonly ["chdf", "sealed", string, Readonly<Record<string, unknown>>];

/** Additional query options passed through to TanStack Query v5 / SWR descriptors. */
export interface SealedQueryOptionsExtras<TTable extends AnyTable = Table> {
  readonly execOptions?: ExecOptions;
  readonly staleTime?: number;
  readonly gcTime?: number;
  readonly enabled?: boolean;
  readonly refetchInterval?: number | false;
  readonly retry?: boolean | number;
  readonly maxPages?: number;
  readonly select?: (data: TTable) => unknown;
  readonly [key: string]: unknown;
}

/** Structural descriptor compatible with `@tanstack/react-query` v5 `queryOptions()` and SWR. */
export interface SealedQueryOptions<TTable extends AnyTable = Table> {
  readonly queryKey: SealedQueryKey;
  readonly queryFn: (ctx?: { readonly signal?: AbortSignal }) => Promise<TTable>;
  readonly [key: string]: unknown;
}

/** Configuration for untyped `sealedInfiniteQueryOptions()`. */
export interface SealedInfiniteQueryConfig {
  readonly params?: Readonly<Record<string, BindValue>>;
  readonly cursorKeys: readonly [string, ...string[]] | readonly string[];
  readonly mapCursorParams: (cursor: string | null) => Readonly<Record<string, BindValue>> | undefined;
  readonly initialPageParam?: string | null;
}

/** Typed configuration for `sealedInfiniteQueryOptions()` over a `SealedClient<M>` (ADR 0243). */
export interface SealedTypedInfiniteQueryConfig<
  TParams extends Readonly<Record<string, BindValue>>,
  TRow extends Schema,
> {
  readonly params?: Partial<TParams>;
  readonly cursorKeys: readonly [keyof TRow & string, ...(keyof TRow & string)[]] | readonly (keyof TRow & string)[];
  readonly mapCursorParams: (cursor: string | null) => Partial<TParams> | undefined;
  readonly initialPageParam?: string | null;
}

/** Structural descriptor compatible with `@tanstack/react-query` v5 `infiniteQueryOptions()`. */
export interface SealedInfiniteQueryOptions<TTable extends AnyTable = Table> {
  readonly queryKey: readonly ["chdf", "sealed", "infinite", string] | readonly ["chdf", "sealed", "infinite", string, Readonly<Record<string, unknown>>];
  readonly initialPageParam: string | null;
  readonly queryFn: (ctx?: { readonly pageParam?: string | null; readonly signal?: AbortSignal }) => Promise<TTable>;
  readonly getNextPageParam: (lastPage: TTable) => string | null;
  readonly [key: string]: unknown;
}

/** Status returned by `SealedResource.status()`. */
export type SealedResourceStatus = "pending" | "fulfilled" | "rejected";

/** Lazy, L10-pure Suspense / React 19 `use()` resource wrapper over a `SealedClient`. */
export interface SealedResource<TTable extends AnyTable = Table> {
  readonly queryKey: SealedQueryKey;
  readonly promise: Promise<TTable>;
  preload(): Promise<TTable>;
  read(): TTable;
  status(): SealedResourceStatus;
  reset(): void;
}

// ============================================================================
// 12. Standard Schema v1.1 & Standard JSON Schema v1 (ADR 0243)
// ============================================================================

/** One validation failure returned by a Standard Schema v1.1 `validate()` call. */
export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
}

/** Result returned by a synchronous Standard Schema v1.1 `validate()` call. */
export type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaV1Issue[] };

/** JSON Schema target identifier understood by Standard JSON Schema v1 (`~standard.jsonSchema`). */
export type StandardJsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0" | (string & {});

/** Options passed to `~standard.jsonSchema.input()` / `.output()`. */
export interface StandardJsonSchemaOptions {
  readonly target: StandardJsonSchemaTarget;
  readonly libraryOptions?: Readonly<Record<string, unknown>>;
}

/** Standard JSON Schema v1 converter hooks (`~standard.jsonSchema`). */
export interface StandardJsonSchemaV1Props {
  readonly input: (options: StandardJsonSchemaOptions) => Record<string, unknown>;
  readonly output: (options: StandardJsonSchemaOptions) => Record<string, unknown>;
}

/** Synchronous, L10-pure Standard Schema v1.1 metadata object emitted by chdf. */
export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: "chdf";
  readonly validate: (value: unknown) => StandardSchemaV1Result<Output>;
  readonly jsonSchema: StandardJsonSchemaV1Props;
  readonly types?: {
    readonly input: Input;
    readonly output: Output;
  };
}

/** Structural Standard Schema v1.1 interface matching external validators (Zod, Valibot, ArkType, etc.). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
    readonly jsonSchema?: StandardJsonSchemaV1Props;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    };
  };
}

/** Structural Standard Schema v1.1 interface guaranteed to expose `~standard.jsonSchema`. */
export interface StandardJSONSchemaV1<Input = unknown, Output = Input> extends StandardSchemaV1<Input, Output> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
    readonly jsonSchema: StandardJsonSchemaV1Props;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    };
  };
}

/** Wrapper exposing a synchronous chdf Standard Schema v1.1 object (`"~standard"`). */
export interface ChdfStandardSchema<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}

type StandardFieldDtype<T> =
  [T] extends [never] ? TAny :
  0 extends 1 & T ? TAny :
  unknown extends T ? TAny :
  [T] extends [boolean] ? TBool :
  [T] extends [bigint] ? TInt<64, true> :
  [T] extends [number] ? TFloat :
  [T] extends [string] ? ([string] extends [T] ? TStr : TEnum<T>) :
  [T] extends [Date | InstantValue] ? TTime :
  [T] extends [DateValue] ? TDate :
  [T] extends [DecimalValue] ? TDecimal :
  [T] extends [readonly (infer E)[]] ? TArray<StandardFieldDtype<NonNullable<E>>, IsNullableValue<E>> :
  [T] extends [ReadonlyMap<infer K, infer V>] ? TMap<StandardFieldDtype<NonNullable<K>>, StandardFieldDtype<NonNullable<V>>, IsNullableValue<V>> :
  [T] extends [Readonly<Record<string, unknown>>] ? TJson :
  TAny;

/** Infer a chdf `TypeSpec` from a TypeScript property value type extracted from a `StandardJSONSchemaV1` schema. */
export type StandardSchemaToTypeSpec<T> =
  [T] extends [never] ? TypeSpec<TAny, boolean> :
  0 extends 1 & T ? TypeSpec<TAny, boolean> :
  unknown extends T ? TypeSpec<TAny, boolean> :
  null extends T ? TypeSpec<StandardFieldDtype<Exclude<T, null | undefined>>, true> :
  undefined extends T ? TypeSpec<StandardFieldDtype<Exclude<T, null | undefined>>, true> :
  TypeSpec<StandardFieldDtype<T>, false>;

/** Infer a `SchemaSpec` record from a `StandardJSONSchemaV1` object's `input` or `output` type (ADR 0243). */
export type StandardSchemaSpecOf<
  S extends StandardJSONSchemaV1<any, any>,
  IO extends "input" | "output" = "output",
> =
  S["~standard"] extends { readonly types?: infer Types }
    ? IO extends keyof Types
      ? [Types[IO]] extends [object]
        ? string extends keyof Types[IO]
          ? SchemaSpec
          : { readonly [K in keyof Types[IO] & string]-?: StandardSchemaToTypeSpec<Types[IO][K]> }
        : SchemaSpec
      : SchemaSpec
    : SchemaSpec;

/** Options for `@chdf/chdf` `fromStandardSchema(schema, options?)` (ADR 0243). */
export interface FromStandardSchemaSpecOptions {
  /** Prefer `"output"` (default) or `"input"` schema when `~standard.jsonSchema` exposes both. */
  readonly io?: "input" | "output";
  /** Map nested object schemas to `t.JSON` instead of named `t.Tuple(...)`. */
  readonly objectsAsJson?: boolean;
}

/** Convert any Standard Schema v1.1 object implementing `StandardJSONSchemaV1` into a typed `SchemaSpec` record (`@chdf/chdf`, L10, ADR 0243). */
export declare function fromStandardSchema<
  const S extends StandardJSONSchemaV1<any, any>,
  const IO extends "input" | "output" = "output",
>(
  schema: S,
  options?: FromStandardSchemaSpecOptions & { readonly io?: IO },
): StandardSchemaSpecOf<S, IO>;

// ---- Wave F8a (ADR 0250): Static cols.*, Malloy nest(), and Kysely-style Connection plugins ----

/** Structural ClickHouse dtype kinds accepted by `cols.byType()`. */
export type ColTypeKind =
  | "int" | "float" | "decimal" | "bool" | "string" | "date" | "time"
  | "enum" | "uuid" | "ip" | "geo" | "h3" | "array" | "map" | "tuple" | "json" | "opaque";

/** Input item accepted by `cols.byType()`. */
export type ColSelectorInput =
  | ColTypeKind
  | TypeSpec<any, any>
  | ((rt: { readonly kind: string; readonly text: string; readonly nullable: boolean }) => boolean);

/** Static key filter tag carried by `ColSelector` for lightweight compile-time schema narrowing. */
export type ColSelectorTag =
  | { readonly op: "all" }
  | { readonly op: "exclude"; readonly keys: string }
  | { readonly op: "prefix"; readonly value: string }
  | { readonly op: "suffix"; readonly value: string }
  | { readonly op: "dynamic" };

type ColSelectorKeys<S extends Schema, Tag> =
  Tag extends { readonly op: "all" } ? keyof S & string
  : Tag extends { readonly op: "exclude"; readonly keys: infer K extends string } ? Exclude<keyof S & string, K>
  : Tag extends { readonly op: "prefix"; readonly value: infer P extends string } ? Extract<keyof S & string, `${P}${string}`>
  : Tag extends { readonly op: "suffix"; readonly value: infer Suf extends string } ? Extract<keyof S & string, `${string}${Suf}`>
  : keyof S & string;

export type ColSelectorPick<S extends Schema, Sel> =
  Sel extends ColSelector<infer Tag>
    ? (Tag extends { readonly op: "dynamic" } ? DynamicSchema : Pick<S, ColSelectorKeys<S, Tag>>)
    : DynamicSchema;

export type ColSelectorOmit<S extends Schema, Sel> =
  Sel extends ColSelector<infer Tag>
    ? (Tag extends { readonly op: "dynamic" } ? DynamicSchema : Omit<S, ColSelectorKeys<S, Tag>>)
    : DynamicSchema;

/** Composable static column selector produced by `cols.*` (L1 non-thenable, L2 frozen, ADR 0250). */
export interface ColSelector<Tag extends ColSelectorTag = { readonly op: "dynamic" }> {
  readonly then?: never;
  readonly _tag?: Tag;
  readonly label: string;
  exclude<const K extends string>(...names: readonly K[]): ColSelector<Tag extends { readonly op: "all" } ? { readonly op: "exclude"; readonly keys: K } : Tag extends { readonly op: "exclude"; readonly keys: infer Prev extends string } ? { readonly op: "exclude"; readonly keys: Prev | K } : { readonly op: "dynamic" }>;
  and(other: ColSelector<any>): ColSelector<{ readonly op: "dynamic" }>;
  intersect(other: ColSelector<any>): ColSelector<{ readonly op: "dynamic" }>;
  or(other: ColSelector<any>): ColSelector<{ readonly op: "dynamic" }>;
  union(other: ColSelector<any>): ColSelector<{ readonly op: "dynamic" }>;
}

/** Static composable column selector builders (`cols.*`, ADR 0250). */
export interface ColsNamespace {
  all(): ColSelector<{ readonly op: "all" }>;
  numeric(): ColSelector<{ readonly op: "dynamic" }>;
  string(): ColSelector<{ readonly op: "dynamic" }>;
  temporal(): ColSelector<{ readonly op: "dynamic" }>;
  measures(): ColSelector<{ readonly op: "dynamic" }>;
  dimensions(): ColSelector<{ readonly op: "dynamic" }>;
  byType(...kindsOrSpecs: readonly [ColSelectorInput, ...ColSelectorInput[]]): ColSelector<{ readonly op: "dynamic" }>;
  matching(pattern: RegExp | ((name: string) => boolean)): ColSelector<{ readonly op: "dynamic" }>;
  exclude<const K extends string>(...names: readonly K[]): ColSelector<{ readonly op: "exclude"; readonly keys: K }>;
  prefix<const P extends string>(p: P): ColSelector<{ readonly op: "prefix"; readonly value: P }>;
  suffix<const Suf extends string>(s: Suf): ColSelector<{ readonly op: "suffix"; readonly value: Suf }>;
}

/** Static composable column selectors (`cols.*`) accepted by `select()`, `drop()`, `assignEach()`, `groupBy()`, and `nest()` (ADR 0250). */
export declare const cols: ColsNamespace;

/** Specification for Malloy-style `frame.nest(name, spec)` (ADR 0250). */
export interface NestSpec<S extends Schema = DynamicSchema> {
  /** Optional parent group keys (column names, `cols.*` selector, record, or callback). Omit to collect into a single row. */
  readonly by?:
    | (keyof S & string)
    | readonly (keyof S & string)[]
    | ColSelector<any>
    | GroupKeyRecord<S>
    | ((r: RowOf<S>) => ExprRecord);
  /** Child fields collected into each nested tuple element (`string[]`, `ColSelector`, record, or callback). */
  readonly select:
    | readonly (keyof S & string)[]
    | ColSelector<any>
    | SelectRecord<S>
    | ((r: RowOf<S>) => ExprRecord);
  /** Optional filter predicate restricting which child rows enter the nested array (`groupArrayIf`). */
  readonly where?: Predicate<S>;
  /** Deduplicate nested tuples via `groupUniqArray` (default `false`). */
  readonly distinct?: boolean;
  /** Optional sibling parent-level aggregate reductions computed in the same `SELECT`. */
  readonly agg?: AggRecord | ((r: RowOf<S>) => AggRecord);
}

/** Context handed to `ConnectionPlugin` lifecycle hooks (ADR 0250). */
export interface PluginContext {
  readonly snapshot: CatalogSnapshot;
  readonly database?: string;
  readonly capabilities: Capabilities;
}

/** Lifecycle plugin attached via `conn.withPlugin(plugin)` (Kysely-style, L8/L10-preserving, ADR 0250). */
export interface ConnectionPlugin {
  readonly name: string;
  /** Pure synchronous Frame/plan transform run before compilation/execution (L10). */
  transformFrame?(frame: AnyFrame, ctx: PluginContext): AnyFrame;
  /** Transform compiled query SQL/params/settings immediately before transport execution. */
  transformQuery?(query: CompiledQuery, ctx: PluginContext): CompiledQuery;
  /** Transform decoded result `Table` (sync or async, e.g. renaming snake_case -> camelCase). */
  transformResult?(table: AnyTable, ctx: PluginContext): AnyTable | Promise<AnyTable>;
  /** Transform insert row objects and options before `Connection.insert()` validation. */
  transformInsert?(
    target: string,
    rows: readonly Record<string, unknown>[],
    options: InsertOptions,
    ctx: PluginContext,
  ): { readonly rows: readonly Record<string, unknown>[]; readonly options?: InsertOptions };
  /** Optional post-query observation hook. */
  afterQuery?(event: { readonly queryId: string; readonly sql: string; readonly rowCount?: number; readonly elapsedMs: number }): void;
}

/** Options for `camelCasePlugin()` (ADR 0250). */
export interface CamelCasePluginOptions {
  readonly toResult?: (name: string) => string;
  readonly toInput?: (name: string) => string;
}

/** Options for `tenantRlsPlugin()` (ADR 0250). */
export interface TenantRlsPluginOptions {
  readonly column: string;
  readonly value: BindValue;
  readonly exemptTables?: readonly string[];
  readonly allowRawQuery?: boolean;
}

/** Built-in plugin translating `snake_case` SQL columns <-> `camelCase` TypeScript row keys/inputs (ADR 0250). */
export declare function camelCasePlugin(options?: CamelCasePluginOptions): ConnectionPlugin;

/** Built-in plugin enforcing a mandatory L8-parameterized tenant predicate on every leaf scan (ADR 0250). */
export declare function tenantRlsPlugin(options: TenantRlsPluginOptions): ConnectionPlugin;

