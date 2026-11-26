// Wide catalogs as TypeScript, written against spec/contracts.ts: the programs
// whose type-check cost BUDGETS.md states and the `budgets` gate holds
// (spec §4.6, §14). Deterministic: the same call gives the same bytes, so the
// compiler's instantiation count for a case changes only when the contracts,
// the compiler or this file does.
//
// The cases follow the ones the v0.4 review timed (docs/history/v0.4-review.md §8).

/** The column types a wide table cycles through. Each is `[builder, generated type]`. */
const KINDS: readonly (readonly [spec: string, type: string])[] = [
  ['t.LowCardinality(t.String)', "ColType<TStr, false>"],
  ['t.DateTime64(3, "UTC")', "ColType<TTime, false>"],
  ["t.UInt64", "ColType<TInt<64, false>, false>"],
  ['t.Enum("A", "B", "C")', 'ColType<TEnum<"A" | "B" | "C">, false>'],
  ["t.Decimal(18, 4)", "ColType<TDecimal, false>"],
  ["t.UInt32", "ColType<TInt<32, false>, false>"],
  ["t.Nullable(t.Float64)", "ColType<TFloat, true>"],
  ["t.String", "ColType<TStr, false>"],
];

/** The columns every chain names. A wide table is these and then filler. */
const NAMED: readonly (readonly [name: string, spec: string])[] = [
  ["symbol", "t.LowCardinality(t.String)"],
  ["ts", 't.DateTime64(3, "UTC")'],
  ["seq", "t.UInt64"],
  ["side", 't.Enum("BUY", "SELL")'],
  ["venue", "t.LowCardinality(t.String)"],
  ["price", "t.Decimal(18, 4)"],
  ["qty", "t.UInt32"],
  ["fee", "t.Nullable(t.Float64)"],
];

const pad = (n: number, width = 4): string => String(n).padStart(width, "0");

const HEADER = (contracts: string): string => `import {
  catalog,
  count,
  t,
  tableRef,
  type CatalogSnapshot,
  type ColType,
  type Frame,
  type TBool,
  type TDecimal,
  type TEnum,
  type TFloat,
  type TInt,
  type TStr,
  type TTime,
} from ${JSON.stringify(contracts)};

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
declare function assert<T extends true>(): void;
type SchemaIn<F> = F extends Frame<infer S> ? S : never;
export type Unused = [typeof catalog, typeof count, typeof t, typeof tableRef, CatalogSnapshot, ColType, TBool, TDecimal, TEnum, TFloat, TInt, TStr, TTime];
`;

/** Nothing but the import: what any program that uses chdf pays first. */
export function baseline(contracts: string): string {
  return HEADER(contracts);
}

/**
 * One table of `columns` columns declared with `tableRef` and `t`, the form
 * that makes the compiler infer the schema from an object literal, and five
 * chains over it: a filtered resample, a left join, an as-of join, a grouped
 * aggregate over a computed column, and a drop, rename and select.
 */
export function wideTable(columns: number, contracts: string): string {
  const filler = Array.from({ length: Math.max(0, columns - NAMED.length) }, (_, i) => `  f${pad(i)}: ${KINDS[i % KINDS.length]![0]},`);
  const last = filler.length ? `f${pad(filler.length - 1)}` : "fee";
  return `${HEADER(contracts)}
const wide = tableRef("bench", "wide", {
${NAMED.map(([name, spec]) => `  ${name}: ${spec},`).join("\n")}
${filler.join("\n")}
});

const quotes = tableRef("bench", "quotes", {
  symbol: t.LowCardinality(t.String),
  available_at: t.DateTime64(3, "UTC"),
  sequence: t.UInt64,
  quote_id: t.String,
  bid: t.Nullable(t.Decimal(18, 4)),
  ask: t.Nullable(t.Decimal(18, 4)),
});

const refs = tableRef("bench", "refs", {
  symbol: t.String,
  venue: t.String,
  lot: t.UInt16,
});

assert<Equal<keyof SchemaIn<typeof wide> & string extends infer K ? (${JSON.stringify(last)} extends K ? true : false) : never, true>>();

// 1. Filter, resample, aggregate, sort.
const bars = wide
  .filter((r) => [r.symbol.eq("SPY"), r.side.is.BUY, r.ts.inRange("2026-10-05T14:30:00Z", "2026-10-05T14:40:00Z")])
  .resample("5m", { on: "ts", by: ["symbol"], tz: "UTC" })
  .agg((r) => ({ volume: r.qty.sum(), vwap: r.price.wavg(r.qty), n: count() }))
  .sortBy("symbol", "ts");
assert<Equal<SchemaIn<typeof bars>["volume"], ColType<TInt<64, false>, false>>>();
assert<Equal<SchemaIn<typeof bars>["vwap"], ColType<TDecimal, true>>>();

// 2. A left join: every column of the wide side survives, the right side turns nullable.
const joined = wide.join(refs, { on: "symbol", how: "left", expect: "m:1" });
assert<Equal<SchemaIn<typeof joined>["venue_right"], ColType<TStr, true>>>();
assert<Equal<SchemaIn<typeof joined>["lot"], ColType<TInt<16, false>, true>>>();
assert<Equal<SchemaIn<typeof joined>[${JSON.stringify(last)}], SchemaIn<typeof wide>[${JSON.stringify(last)}]>>();

// 3. An as-of join with a validated match.
const matched = wide.asofJoin(quotes, {
  on: "symbol",
  time: ["ts", "available_at"],
  tolerance: "2s",
  allowExact: true,
  tieBreak: "sequence",
  validateMatch: { valid: (q) => q.bid.gt(0).and(q.ask.ge(q.bid)), as: "quote_status" },
});
assert<Equal<SchemaIn<typeof matched>["quote_status"], ColType<TEnum<"valid" | "invalid" | "unmatched">, false>>>();
assert<Equal<SchemaIn<typeof matched>["bid"], ColType<TDecimal, true>>>();

// 4. A computed column, then a grouped aggregate over it.
const byVenue = wide
  .assign((r) => ({ notional: r.price.mul(r.qty) }))
  .groupBy(["symbol", "venue"])
  .agg((r) => ({ notional: r.notional.sum(), trades: count(), worst: r.fee.max() }))
  .sortBy("symbol")
  .limit(100);
assert<Equal<SchemaIn<typeof byVenue>["trades"], ColType<TInt<64, false>, false>>>();

// 5. Drop, rename, select: the verbs that rebuild the schema.
const narrow = wide.drop("fee", "venue").rename({ qty: "quantity" }).select("symbol", "ts", "quantity", "price").distinct();
assert<Equal<keyof SchemaIn<typeof narrow>, "symbol" | "ts" | "quantity" | "price">>();

export { bars, byVenue, joined, matched, narrow };
`;
}

/**
 * A catalog as `chdf pull` generates it: `tables` tables of `columns`
 * columns across ten databases, as a type, with three chains through
 * `catalog<Catalog>(snapshot)`.
 */
export function wideCatalog(tables: number, columns: number, contracts: string): string {
  const databases = 10;
  const table = (index: number): string => {
    const named = ["      readonly symbol: ColType<TStr, false>;", "      readonly ts: ColType<TTime, false>;", "      readonly ok: ColType<TBool, false>;", "      readonly qty: ColType<TInt<32, false>, false>;"];
    const filler = Array.from({ length: Math.max(0, columns - named.length) }, (_, i) => `      readonly f${pad(i, 3)}: ${KINDS[(i + index) % KINDS.length]![1]};`);
    return `    t${pad(index)}: {\n${[...named, ...filler].join("\n")}\n    };`;
  };
  const database = (d: number): string => {
    const own = Array.from({ length: tables }, (_, i) => i).filter((i) => i % databases === d);
    return `  db${d}: {\n${own.map(table).join("\n")}\n  };`;
  };
  const lastTable = `t${pad(tables - 1)}`;
  const lastDatabase = `db${(tables - 1) % databases}`;
  return `${HEADER(contracts)}
type Catalog = {
${Array.from({ length: Math.min(databases, tables) }, (_, d) => database(d)).join("\n")}
};

declare const snapshot: CatalogSnapshot;
const model = catalog<Catalog>(snapshot);

// 1. A filter and a projection on the first table.
const hits = model.db.db0.t0000.filter((r) => r.ok.and(r.symbol.str.startsWith("S"))).select("symbol", "ts");
assert<Equal<keyof SchemaIn<typeof hits>, "symbol" | "ts">>();

// 2. A grouped aggregate on the last one.
const totals = model.db.${lastDatabase}.${lastTable}
  .groupBy("symbol")
  .agg((r) => ({ n: count(), qty: r.qty.sum() }))
  .sortBy("symbol");
assert<Equal<SchemaIn<typeof totals>["qty"], ColType<TInt<64, false>, false>>>();

// 3. A join between two tables of the catalog.
const both = model.db.db0.t0000.join(model.db.${lastDatabase}.${lastTable}.select("symbol", "qty"), { on: "symbol", how: "left" });
assert<Equal<SchemaIn<typeof both>["qty_right"], ColType<TInt<32, false>, true>>>();

export { both, hits, totals };
`;
}

/** `columns` string columns that each suggest `values` values (§4.2, §4.6), compared and narrowed. */
export function hintUnions(columns: number, values: number, contracts: string): string {
  const column = (c: number): string => `  h${c}: t.LowCardinality(t.Hint(${Array.from({ length: values }, (_, v) => JSON.stringify(`V${c}_${pad(v)}`)).join(", ")})),`;
  return `${HEADER(contracts)}
const hinted = tableRef("bench", "hinted", {
${Array.from({ length: columns }, (_, c) => column(c)).join("\n")}
  n: t.UInt32,
});

${Array.from({ length: columns }, (_, c) => `const eq${c} = hinted.filter((r) => r.h${c}.eq("V${c}_${pad(values - 1)}").or(r.h${c}.eq("not suggested, and still accepted")));`).join("\n")}
const grouped = hinted.groupBy(["h0"]).agg((r) => ({ n: count(), total: r.n.sum() }));
assert<Equal<SchemaIn<typeof hinted>["h0"] extends ColType<TStr<infer H>, false> ? (${JSON.stringify(`V0_${pad(values - 1)}`)} extends H ? true : false) : false, true>>();
assert<Equal<SchemaIn<typeof grouped>["n"], ColType<TInt<64, false>, false>>>();

export { ${Array.from({ length: columns }, (_, c) => `eq${c}`).join(", ")}, grouped };
`;
}

export interface Case {
  readonly name: string;
  readonly about: string;
  readonly source: (contracts: string) => string;
}

/** Every case the experiment measures (experiments/E11). The gate checks the ones BUDGETS.md names. */
export const CASES: readonly Case[] = [
  { name: "baseline", about: "Importing the contracts only", source: baseline },
  { name: "table-50", about: "A 50-column table, five chains with a left join and an as-of join", source: (c) => wideTable(50, c) },
  { name: "table-400", about: "A 400-column table, the same chains", source: (c) => wideTable(400, c) },
  { name: "table-1600", about: "A 1 600-column table, the same chains", source: (c) => wideTable(1600, c) },
  { name: "catalog-300x40", about: "A generated catalog of 300 tables of 40 columns, three chains", source: (c) => wideCatalog(300, 40, c) },
  { name: "catalog-3000x40", about: "A generated catalog of 3 000 tables of 40 columns, three chains", source: (c) => wideCatalog(3000, 40, c) },
  { name: "hints-5x200", about: "Five columns with 200 suggested values each", source: (c) => hintUnions(5, 200, c) },
];
