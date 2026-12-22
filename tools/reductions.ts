// reductions.json by a run (spec §5.3, decision 0041). For each cell, the SQL chdf writes for it, run on the engine the
// environment names (dogfood/engine.ts) and held to the reference interpreter. A cell is `ok` where every chain of it agrees;
// `{ error }` where the builders or pass 1 refuse it with a code that is not E-CAPABILITY; and it stays unknown, saying what it
// waits for, where it does not compile yet. Scope `none` is run as an aggregation of every row and by a group; `over` (#253),
// `cum` (#254) and `roll.rows` (#255) over a partition and over every row, beside the rows each is computed for. The cells of
// `roll.time` stay unknown until its package (#259): a cell is established by running the SQL chdf writes for it.
//
//   node tools/reductions.ts            the cells as derived on the engine, against spec/data/reductions.json
//   node tools/reductions.ts --write    write them, with this engine added to `servers`
//
// On a server: CHDF_ENGINE_URL=http://127.0.0.1:28123 CHDF_ENGINE_RESET=1 node tools/reductions.ts, with CHDF_ENGINE_PROFILE in
// front for a profile (AGENTS.md, Commands). A change to a lowering or to a cell is run so on 26.8 under its three profiles and on
// the newest release under its two before it merges; `--write` keeps every server already listed, so the list says where a cell
// was once established, not where it was run last.
//
// test/reductions.test.ts derives them again on every commit, and the conformance matrix on every server and profile.

import { readFileSync, writeFileSync } from "node:fs";
import { Engine } from "../dogfood/engine.ts";
import { establish } from "../src/bind.ts";
import { ChdfError, count, cumeDist, denseRank, law, lit, nthValue, ntile, percentRank, rank, rowNumber, t, tableRef, when, windowFunnel } from "../src/index.ts";
import { canonicalize, type Plan } from "../src/plan.ts";
import { wireParams } from "../src/wire.ts";
import { cellSql, compare, serverText, tableData } from "../test/differential.ts";
import { interpret, parseType, type Ty, type Value } from "../test/reference.ts";
import { cellsTable, reductionCells, render, waitsFor, type Cell, type ReductionsFile } from "./data.ts";

export const DATABASE = "chdf_reductions";
const COLUMNS = { g: t.String, k: t.UInt8, x: t.Nullable(t.Float64), y: t.Nullable(t.Float64), i: t.Int64, w: t.Nullable(t.Int32), n: t.UInt8, ts: t.Nullable(t.DateTime64(3, "UTC")) };
const TYPES: readonly (readonly [string, string])[] = [["g", "String"], ["k", "UInt8"], ["x", "Nullable(Float64)"], ["y", "Nullable(Float64)"], ["i", "Int64"], ["w", "Nullable(Int32)"], ["n", "UInt8"], ["ts", "Nullable(DateTime64(3, 'UTC'))"]];
/**
 * Rows that meet every rule a cell is held to: a repeat, which distinct takes once; both zeros, which distinct takes as one; a NULL
 * in one argument and not the other, which the joint sample skips; a NaN; a group with no value of x, and one with a single value;
 * and rows the condition of `where` removes (k = 0), which would change every answer. Every float sum here is exact, so no answer
 * depends on the order of addition. `n` tells the rows apart, so an order by it is total (S1), and the times tie, are NULL, and come
 * in another order than `n`, for first, last and ewm (decision 0058).
 */
const ROWS: readonly (readonly (string | number | null)[])[] = [
  ["a", 1, 1, 2, 3, 1, 1, "2026-01-01T03:00:00Z"],
  ["a", 1, 1, 2, 3, 1, 2, "2026-01-01T01:00:00Z"],
  ["a", 1, -0, 4, -5, 2, 3, "2026-01-01T01:00:00Z"],
  ["a", 1, 0, null, 7, null, 4, null],
  ["a", 0, 1000, 1000, 1000, 9, 5, "2026-01-01T00:00:00Z"],
  ["b", 1, NaN, 1, 2, 3, 6, "2026-01-01T00:00:00Z"],
  ["b", 1, null, 5, 4, 2, 7, "2026-01-01T02:00:00Z"],
  ["b", 0, null, null, 100, null, 8, null],
  ["c", 1, null, null, 9, null, 9, "2026-01-01T00:00:00Z"],
  ["d", 1, 2.5, 3, 1, 4, 10, "2026-01-01T00:00:01Z"],
];

type Row = typeof COLUMNS extends infer C ? { readonly [K in keyof C]: any } : never;
/** What each kernel is asked: every option it lowers, over a float, an integer and a column that can be NULL. */
const MEASURES: Readonly<Record<string, (r: Row) => readonly any[]>> = {
  count: (r) => [r.x.count(), r.w.count(), count()],
  sum: (r) => [r.x.sum(), r.i.sum(), r.x.sum({ minCount: 2 }), r.x.sumOrNull(), r.w.sum({ minCount: 0 })],
  mean: (r) => [r.x.mean(), r.i.mean()],
  min: (r) => [r.x.min(), r.i.min()],
  max: (r) => [r.x.max(), r.w.max()],
  nunique: (r) => [r.x.nunique(), r.w.nunique()],
  quantile: (r) => [r.x.quantile(0.25), r.i.median()],
  quantiles: (r) => [r.x.quantiles([0.25, 0.75]), r.i.quantiles([0, 0.5, 1])],
  topK: (r) => [r.k.topK(2), r.k.topK(1, { loadFactor: 4 }), r.k.eq(1).topK(2), when(r.x.isNull(), lit(null, t.UInt8), r.k).topK(2)],
  windowFunnel: (r) => [
    windowFunnel("2h", r.ts, r.k.eq(1), r.i.gt(0)),
    windowFunnel({ window: "2h", on: r.ts, conditions: [r.k.eq(1), r.i.gt(0), r.y.notNull()], mode: "strict_deduplication" }),
    windowFunnel({ window: "2h", on: r.ts, conditions: [r.k.eq(1), r.i.gt(0)], mode: "strict_order" }),
    windowFunnel({ window: "2h", on: r.ts, conditions: [r.k.eq(1), r.i.gt(0)], mode: "strict_increase" }),
    windowFunnel({ window: "2h", on: r.ts, conditions: [r.k.eq(1), r.i.gt(0)], mode: "strict_once" }),
    windowFunnel(5, r.n, r.k.eq(1), r.i.gt(0)),
  ],
  var: (r) => [r.x.var(), r.x.var({ ddof: 0 }), r.i.var(), r.w.var({ ddof: 0 })],
  std: (r) => [r.x.std(), r.x.std({ ddof: 0 }), r.i.std(), r.w.std({ ddof: 0 })],
  cov: (r) => [r.x.cov(r.y), r.x.cov(r.y, { ddof: 0 }), r.i.cov(r.w), r.w.cov(r.x, { ddof: 0 })],
  corr: (r) => [r.x.corr(r.y), r.i.corr(r.w)],
  wavg: (r) => [r.x.wavg(r.y), r.i.wavg(r.w), r.x.wavg(r.w)],
  // Ordered by n, which tells the rows apart, in each direction, and by the time with n to break its ties, its NULLs first.
  first: (r) => [r.x.first({ orderBy: "n" }), r.w.first({ orderBy: { by: "n", dir: "desc" } }), r.i.first({ orderBy: [{ by: "ts", nulls: "first" }, "n"] })],
  last: (r) => [r.x.last({ orderBy: "n" }), r.w.last({ orderBy: { by: "n", dir: "desc" } }), r.i.last({ orderBy: [{ by: "ts", nulls: "first" }, "n"] })],
  argMax: (r) => [r.x.argMax(r.n), r.w.argMax([r.g.eq("a"), r.n]), r.i.argMax([r.ts, r.n])],
  argMin: (r) => [r.x.argMin(r.n), r.w.argMin([r.g.eq("a"), r.n]), r.i.argMin([r.ts, r.n])],
  groupArray: (r) => [r.x.groupArray(), r.w.groupArray(), r.g.groupArray()],
  groupUniqArray: (r) => [r.x.groupUniqArray(), r.w.groupUniqArray(), r.g.groupUniqArray()],
  stringAgg: (r) => [r.g.stringAgg(",")],
  any: (r) => [r.x.any(), r.w.any(), r.i.any()],
  anyLast: (r) => [r.x.anyLast(), r.w.anyLast(), r.i.anyLast()],
  ewm: (r) => [r.x.ewm({ halflife: { rows: 2 }, orderBy: "n" }), r.i.ewm({ halflife: { rows: 1 }, orderBy: { by: "n", dir: "desc" } }), r.w.ewm({ halflife: "1h", orderBy: ["ts", "n"] })],
  // rowNumber in an order n makes total; rank and denseRank by x, whose NaN, NULLs and two zeros tie where S2 and S5 say, and by the
  // time, descending, which ties too, with NULLs first (decision 0073).
  rowNumber: () => [rowNumber({ orderBy: "n" }), rowNumber({ orderBy: [{ by: "ts", nulls: "first" }, { by: "n", dir: "desc" }] })],
  rank: () => [rank({ orderBy: "x" }), rank({ orderBy: [{ by: "ts", dir: "desc", nulls: "first" }] })],
  denseRank: () => [denseRank({ orderBy: "x" }), denseRank({ orderBy: [{ by: "ts", dir: "desc", nulls: "first" }] })],
  ntile: () => [ntile(3, { orderBy: "n" }), ntile(2, { orderBy: [{ by: "ts", nulls: "first" }, { by: "n", dir: "desc" }] })],
  percentRank: () => [percentRank({ orderBy: "x" }), percentRank({ orderBy: [{ by: "ts", dir: "desc", nulls: "first" }] })],
  cumeDist: () => [cumeDist({ orderBy: "x" }), cumeDist({ orderBy: [{ by: "ts", dir: "desc", nulls: "first" }] })],
  nthValue: (r) => [nthValue(r.x, 2, { orderBy: "n" }), nthValue(r.i, 4, { orderBy: [{ by: "n", dir: "desc" }] })],
};

const label = (db: Engine): string => `${db.target.url ? "ClickHouse" : "embedded"} ${db.version()}`;

export interface Derived {
  readonly server: string;
  readonly cells: ReductionsFile["cells"];
  readonly unknown: ReductionsFile["unknown"];
  /** Chains whose answer on the engine is not the reference's. A cell with one is not established. */
  readonly problems: readonly string[];
}

const normAtom = (raw: string): string => {
  const s = raw.trim();
  if (/^nan$/i.test(s)) return "nan";
  if (s === "Infinity") return "inf";
  if (s === "-Infinity") return "-inf";
  if (s === "-0" || s === "-0.0") return "0";
  return s;
};
const formatRefCell = (v: Value, ty: Ty): string | null => {
  if (v === null) return null;
  if (ty.kind === "float") return normAtom(String(v));
  return serverText(v, ty);
};
const normalizeArr = (cell: string | null): string | null => {
  if (cell === null || !cell.startsWith("[") || !cell.endsWith("]")) return cell;
  const inner = cell.slice(1, -1);
  if (!inner) return "[]";
  return `[${inner.split(",").map(normAtom).sort().join(",")}]`;
};
const normalizeCsv = (cell: string | null): string | null => (cell === null ? null : cell.split(",").sort().join(","));

function compareUnordered(
  kernel: string,
  distinct: boolean,
  scope: string,
  rows: readonly Record<string, string | null>[],
  answer: ReturnType<typeof interpret>,
): string | undefined {
  if (kernel === "groupArray" || kernel === "groupUniqArray") {
    const sortElems = kernel === "groupUniqArray" || distinct || scope === "none" || scope === "over" || scope === "roll.time";
    if (!sortElems) return compare(rows, answer);
    const cols = answer.columns;
    const key = (r: (string | null)[]): string => JSON.stringify(r);
    const sSorted = rows.map((r) => key(cols.map(({ name }) => {
      const val = r[name] ?? null;
      return val === null ? null : name.startsWith("m") ? normalizeArr(val) : normAtom(val);
    }))).sort();
    const rSorted = answer.rows.map((r) => key(r.map((v, i) => {
      const val = formatRefCell(v, cols[i]!.type);
      return val === null ? null : cols[i]!.name.startsWith("m") ? normalizeArr(val) : normAtom(val);
    }))).sort();
    if (sSorted.length !== rSorted.length) return `row count ${sSorted.length} != ${rSorted.length}`;
    for (let i = 0; i < sSorted.length; i++) if (sSorted[i] !== rSorted[i]) return `row ${i}: server=${sSorted[i]} ref=${rSorted[i]}`;
    return undefined;
  }
  if (kernel === "stringAgg") {
    const sortTokens = distinct || scope === "none" || scope === "over" || scope === "roll.time";
    if (!sortTokens) return compare(rows, answer);
    const cols = answer.columns;
    const key = (r: (string | null)[]): string => JSON.stringify(r);
    const sSorted = rows.map((r) => key(cols.map(({ name }) => {
      const val = r[name] ?? null;
      return val === null ? null : name.startsWith("m") ? normalizeCsv(val) : normAtom(val);
    }))).sort();
    const rSorted = answer.rows.map((r) => key(r.map((v, i) => {
      const val = formatRefCell(v, cols[i]!.type);
      return val === null ? null : cols[i]!.name.startsWith("m") ? normalizeCsv(val) : normAtom(val);
    }))).sort();
    if (sSorted.length !== rSorted.length) return `row count ${sSorted.length} != ${rSorted.length}`;
    for (let i = 0; i < sSorted.length; i++) if (sSorted[i] !== rSorted[i]) return `row ${i}: server=${sSorted[i]} ref=${rSorted[i]}`;
    return undefined;
  }
  if (kernel === "any" || kernel === "anyLast") {
    // any/anyLast pick an arbitrary non-NULL value per group/window: verify exact row count, key alignment, and nullability match.
    const cols = answer.columns;
    if (rows.length !== answer.rows.length) return `row count ${rows.length} != ${answer.rows.length}`;
    const mask = (vals: (string | null)[]): string => JSON.stringify(vals.map((v, i) => (v === null ? null : cols[i]!.name.startsWith("m") ? "NON_NULL" : normAtom(v))));
    const sMask = rows.map((r) => mask(cols.map(({ name }) => (r[name] ?? null)))).sort();
    const rMask = answer.rows.map((r) => mask(r.map((v, i) => formatRefCell(v, cols[i]!.type)))).sort();
    for (let i = 0; i < sMask.length; i++) if (sMask[i] !== rMask[i]) return `nullability mismatch row ${i}: server=${sMask[i]} ref=${rMask[i]}`;
    return undefined;
  }
  return compare(rows, answer);
}

/** The cells of scope `none`, `over`, `cum` and `roll.rows`, derived on `db` under its profile. */
export function derive(db: Engine = new Engine()): Derived {
  db.create(DATABASE);
  db.exec(`CREATE TABLE IF NOT EXISTS \`${DATABASE}\`.\`reductions\` (${TYPES.map(([name, type]) => `\`${name}\` ${type}`).join(", ")}) ENGINE = Memory`);
  db.exec(`TRUNCATE TABLE \`${DATABASE}\`.\`reductions\``);
  const data = tableData({ columns: TYPES, rows: ROWS as never });
  const types = TYPES.map(([, type]) => parseType(type));
  db.exec(`INSERT INTO \`${DATABASE}\`.\`reductions\` VALUES ${data.rows.map((row) => `(${row.map((cell, i) => cellSql(cell, types[i]!)).join(", ")})`).join(", ")}`);
  const tables = new Map([[`${DATABASE}.reductions`, data]]);
  // n tells the rows apart: stated, so that an order by it is total (S1, §8.3).
  const table = tableRef(DATABASE, "reductions", COLUMNS).expect(law.unique("n"), { assume: true });
  const cells: { -readonly [K in keyof ReductionsFile["cells"][number]]: ReductionsFile["cells"][number][K] }[] = [];
  const unknown: Cell[] = [];
  const problems: string[] = [];
  for (const cell of reductionCells(readFileSync(new URL("../spec/contracts.ts", import.meta.url), "utf8"))) {
    const where = cell.combinators.includes("where");
    const distinct = cell.combinators.includes("distinct");
    const measures = (r: Row) => {
      const made = MEASURES[cell.kernel]!(r)
        // count() has no argument, and under distinct it is E-COMBO at the node: the cell is count(x)'s.
        .filter((m) => !(distinct && m.node.kind === "agg" && m.node.kernel === "count" && m.node.args.length === 0))
        .map((m) => (where ? m.where(r.k.eq(1)) : m))
        .map((m) => (distinct ? m.distinct() : m));
      return Object.fromEntries(made.map((m, i) => [`m${i}`, m]));
    };
    // Under a window, each measure over the partition by g and over every row, beside the rows it is computed for: `over` all of
    // them, `cum` those up to the row in the order of n, which tells the rows apart (S1), one way and the other, and `roll` over
    // rows or over elapsed time on ts (including ties and NULL times, S17).
    const windowed = (options: object) => (r: Row) => Object.fromEntries(Object.entries(measures(r)).map(([name, m]) => [name, (m as any)[cell.scope.replace(/\..*/, "")](options)]));
    let result: ReductionsFile["cells"][number]["result"] = "ok";
    try {
      const frames =
        cell.scope === "over" ? [table.assign(windowed({ by: "g" }) as never), table.assign(windowed({}) as never)]
        : cell.scope === "cum" ? [table.assign(windowed({ by: "g", orderBy: "n" }) as never), table.assign(windowed({ orderBy: { by: "n", dir: "desc" } }) as never)]
        // Over rows: two, and three with fewer than two values NULL, in the order of n one way and the other.
        : cell.scope === "roll.rows" ? [table.assign(windowed({ rows: 2, by: "g", orderBy: "n" }) as never), table.assign(windowed({ rows: 3, orderBy: { by: "n", dir: "desc" }, minPeriods: 2 }) as never)]
        // Over time: (t - 2h, t] by g, and [t - 2h, t] over every row with minPeriods 2 (S17, decision 0087).
        : cell.scope === "roll.time" ? [table.assign(windowed({ window: "2h", on: "ts", by: "g" }) as never), table.assign(windowed({ window: "2h", on: "ts", closed: "both", minPeriods: 2 }) as never)]
        : [table.agg(measures as never), table.groupBy("g").agg(measures as never)];
      for (const frame of frames as any[]) {
        const compiled = establish(() => frame.sql());
        const rows = db.query(compiled.sql, wireParams(compiled));
        const answer = interpret(JSON.parse(canonicalize(frame.toIR())) as Plan, tables);
        const open = [...answer.unspecified, ...answer.indeterminate];
        const why = open.length ? `the reference leaves it open: ${open.join(", ")}` : compareUnordered(cell.kernel, distinct, cell.scope, rows, answer);
        if (why) problems.push(`${cell.kernel} [${cell.combinators.join(", ")}]: ${why}\n  ${compiled.sql}`);
      }
    } catch (error) {
      if (!(error instanceof ChdfError)) throw error;
      if (error.code === "E-CAPABILITY") {
        unknown.push({ ...cell, waits: waitsFor(cell) });
        continue;
      }
      result = { error: error.code };
    }
    if (!problems.some((p) => p.startsWith(`${cell.kernel} [${cell.combinators.join(", ")}]`))) cells.push({ ...cell, result });
  }
  return { server: label(db), cells, unknown, problems };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = new URL("../spec/data/reductions.json", import.meta.url);
  const derived = derive();
  for (const problem of derived.problems) console.log(problem);
  console.log(`${derived.server}: ${derived.cells.length} cells established, ${derived.unknown.length} unknown, ${derived.problems.length} problems`);
  if (process.argv.includes("--write")) {
    if (derived.problems.length) process.exit(1);
    const was = JSON.parse(readFileSync(file, "utf8")) as ReductionsFile & { readonly source: string; readonly version: string };
    const servers = [...new Set([...was.servers, derived.server])].sort();
    const written = { source: was.source, version: was.version, servers, cells: derived.cells, unknown: derived.unknown };
    writeFileSync(file, `${render(written)}\n`);
    writeFileSync(new URL("../spec/data/cells.json", import.meta.url), `${JSON.stringify(cellsTable(written), null, 2)}\n`);
    console.log(`spec/data/reductions.json: written, servers ${servers.join(", ")}`);
  }
}
