// The differential harness (spec §14): one case, two answers. The compiler's SQL runs on a real
// ClickHouse and the reference interpreter evaluates the same plan from its canonical bytes, and
// the two tables are compared: in order where the plan gives one, as multisets where it does not.
//
// Also here: the compiler mutants a search must find, and the disagreements that are known.

import { Engine, setParams, type Row } from "../dogfood/engine.ts";
import { canonicalize, type Plan, type PlanNode } from "../src/plan.ts";
import { reads, testing, type Context, type Rule } from "../src/rewrite.ts";
import type { Node } from "../src/expr.ts";
import { canonical } from "../src/value.ts";
import type { RType } from "../src/types.ts";
import { wireParams } from "../src/wire.ts";
import { DATABASE, REFERENCE_NOW, REFERENCE_NOW_NS, TIME_TYPES, asofCase, bindingsOf, exprCase, frameOf, generateCase, joinCase, limitByCase, numericCase, orderedRowCase, reached, reductionCase, resampleCase, rollTimeCase, sentOf, show, spec, tableOf, temporalCase, unionCase, type Case, type Options, type X } from "./generate.ts";
import { STATISTIC_TOLERANCE, interpret, parseType, wallParts, type Answer, type Table, type Ty, type Value, type Watch } from "./reference.ts";

// ---- a case as a table, for each side ---------------------------------------------------------

function cellCanonical(cell: unknown, rt: RType): string | null {
  if (cell === null) return null;
  if (rt.kind === "array") return JSON.stringify((cell as readonly unknown[]).map((el) => cellCanonical(el, rt.item!)));
  if (rt.kind === "map") return JSON.stringify((cell as readonly (readonly [unknown, unknown])[]).map(([k, v]) => [cellCanonical(k, rt.key!), cellCanonical(v, rt.item!)]));
  return canonical(cell, rt) as string;
}

/** The case's table as the interpreter reads one: canonical text per cell. */
export function tableData(c: Pick<Case, "columns" | "rows">): Table {
  const types = c.columns.map(([, type]) => spec(type).rt);
  return {
    columns: c.columns.map(([name, type]) => ({ name, type })),
    rows: c.rows.map((row) => row.map((cell, i) => cellCanonical(cell, types[i]!))),
  };
}

/**
 * The same table with its columns in the order the frame has them. `tableRef` takes its columns as a
 * record, and JavaScript lists a record's integer-like keys first: a column named `2024` leads the
 * frame wherever the table has it. The frame's order is the schema the plan is compiled against.
 */
function asFramed(c: Pick<Case, "table" | "columns" | "rows">): Table {
  const data = tableData(c);
  const order = tableOf(c).cols.map((col) => data.columns.findIndex((column) => column.name === col.name));
  return { columns: order.map((i) => data.columns[i]!), rows: data.rows.map((row) => order.map((i) => row[i]!)) };
}

const tick = (name: string): string => "`" + name.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A day number as the server writes a date. */
const dayText = (days: bigint): string => new Date(Number(days) * 86_400_000).toISOString().slice(0, 10);

const zoneOf = (ty: Ty): string | undefined => /'([^']*)'\)$/.exec(ty.text)?.[1];
const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Ticks since the epoch as the server writes an instant in `tz` (default UTC). */
function instantText(ticks: bigint, digits: number, tz = "UTC"): string {
  const per = 10n ** BigInt(digits);
  const seconds = ticks / per - (ticks % per < 0n ? 1n : 0n);
  const frac = ticks - seconds * per;
  let whole: string;
  if (tz === "UTC") {
    whole = new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace("T", " ");
  } else {
    const w = wallParts(seconds, tz);
    whole = `${String(w.y).padStart(4, "0")}-${pad2(w.m)}-${pad2(w.d)} ${pad2(w.h)}:${pad2(w.mi)}:${pad2(w.s)}`;
  }
  return digits ? `${whole}.${String(frac).padStart(digits, "0")}` : whole;
}

/** One cell as an expression of an INSERT. Nothing the generator drew is spliced: text travels as hex and floats as their bytes. */
export function cellSql(text: string | null, ty: Ty): string {
  if (text === null) return "NULL";
  switch (ty.kind) {
    case "float": {
      const view = new DataView(new ArrayBuffer(8));
      if (ty.bits === 32) view.setFloat32(0, Number(text), true);
      else view.setFloat64(0, Number(text), true);
      return `reinterpret(unhex('${hex(new Uint8Array(view.buffer, 0, ty.bits / 8))}'), '${ty.text}')`;
    }
    case "string": case "enum": return `CAST(unhex('${hex(new TextEncoder().encode(text))}') AS ${ty.text})`;
    case "date": return `CAST('${dayText(BigInt(text))}' AS ${ty.text})`;
    case "time": {
      const tz = zoneOf(ty);
      if (tz && tz !== "UTC") {
        const utcType = ty.text.startsWith("DateTime64") ? `DateTime64(${ty.scale}, 'UTC')` : "DateTime('UTC')";
        return `toTimeZone(CAST('${instantText(BigInt(text), ty.scale)}' AS ${utcType}), '${tz}')`;
      }
      return `CAST('${instantText(BigInt(text), ty.scale)}' AS ${ty.text})`;
    }
    case "array": {
      const items = JSON.parse(text) as (string | null)[];
      return items.length ? `CAST([${items.map((el) => cellSql(el, ty.item!)).join(", ")}] AS ${ty.text})` : `CAST([] AS ${ty.text})`;
    }
    case "map": {
      const pairs = JSON.parse(text) as [string, string | null][];
      return pairs.length ? `CAST(map(${pairs.flatMap(([k, v]) => [cellSql(k, ty.key!), cellSql(v, ty.item!)]).join(", ")}) AS ${ty.text})` : `CAST(map() AS ${ty.text})`;
    }
    default: return `CAST('${text}' AS ${ty.text})`;
  }
}

/**
 * What a generated table stores under a NULL of every nullable scalar type: a non-default extreme value of its type.
 * A Nullable column keeps a value under each NULL (`if(c, NULL, x)` and `nullIf(x, y)` leave x there, and an INSERT
 * stores it), and a server computes over it before putting the NULL back: a lowering that converts, parses, or divides
 * what it finds there fails the query for a row whose answer is NULL (decision 0045, experiment E20, #182).
 */
export function underNull(ty: Ty): string | null {
  if (!ty.nullable) return null;
  switch (ty.kind) {
    case "int": return String(ty.signed ? (1n << BigInt(ty.bits - 1)) - 1n : (1n << BigInt(ty.bits)) - 1n);
    case "decimal": return ty.scale === ty.bits ? `0.${"9".repeat(ty.scale)}` : `${"9".repeat(ty.bits - ty.scale)}${ty.scale ? `.${"9".repeat(ty.scale)}` : ""}`;
    case "float": return ty.bits === 32 ? "3.4028234663852886e38" : "1.7976931348623157e308";
    case "bool": return "true";
    case "string": return ty.text.startsWith("FixedString") ? "~" : "under_null";
    case "enum": return ty.labels[ty.labels.length - 1] ?? null;
    case "date": return ty.text === "Date" ? "65535" : "120529";
    case "time": {
      if (ty.text.startsWith("DateTime64")) return String(4102444799n * 10n ** BigInt(ty.scale));
      return "2147483647";
    }
    case "uuid": return "ffffffff-ffff-ffff-ffff-ffffffffffff";
    case "ip": return ty.text === "IPv4" ? "255.255.255.255" : "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff";
    default: return null;
  }
}

// ---- comparing ----------------------------------------------------------------------------------

/**
 * Floats are compared with a stated tolerance (spec §14): twelve digits. NaN is NaN, and -0 is not 0, except in a
 * column a reduction produced, where which zero comes back is not specified (S3, decision 0036).
 */
const TOLERANCE = 1e-12;
/** ClickHouse server vectorized SIMD `log()` / `exp()` has ~1e-9 relative error vs IEEE 754 `Math.log`/`Math.exp` (decision 0127). */
const FAST_MATH_TOLERANCE = 1e-8;

function sameFloat(a: number, b: number, eitherZero = false, tol = TOLERANCE): boolean {
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) && Number.isNaN(b);
  if (a === b) return eitherZero || Object.is(a, b);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b));
}

/** One element formatted inside a ClickHouse TSV Array or Map literal (after outer TSV unescape). */
function serverElement(v: Value, ty: Ty): string {
  if (v === null) return "NULL";
  if (ty.kind === "float") {
    const x = v as number;
    return Number.isNaN(x) ? "nan" : x === Infinity ? "inf" : x === -Infinity ? "-inf" : Object.is(x, -0) ? "-0" : String(x);
  }
  if (/^(string|enum|date|time|uuid|ip)$/.test(ty.kind)) return `'${serverText(v, ty)}'`;
  return serverText(v, ty);
}

/** The server's text for a value that is not a float. */
export function serverText(v: Exclude<Value, null>, ty: Ty): string {
  switch (ty.kind) {
    case "decimal": {
      const n = v as bigint;
      const digits = (n < 0n ? -n : n).toString().padStart(ty.scale + 1, "0");
      const text = ty.scale ? `${digits.slice(0, -ty.scale)}.${digits.slice(-ty.scale)}`.replace(/\.?0+$/, "") : digits;
      return n < 0n ? `-${text}` : text;
    }
    case "date": return dayText(v as bigint);
    case "time": return instantText(v as bigint, ty.scale, zoneOf(ty) ?? "UTC");
    case "array": return `[${(v as readonly Value[]).map((el) => serverElement(el, ty.item!)).join(",")}]`;
    case "map": return `{${(v as readonly (readonly [Value, Value])[]).map(([k, val]) => `${serverElement(k, ty.key!)}:${serverElement(val, ty.item!)}`).join(",")}}`;
    default: return String(v);
  }
}

/**
 * The results of var, std, cov and corr, which a server computes by its own algorithm in Float64 and the reference exactly and
 * rounded once (decision 0041). One the algorithm gives exactly (0 where a side does not vary) is compared exactly; any other is
 * compared within this tolerance of the size the reference holds it to (`#statistic` in test/reference.ts). That size is the size
 * of its deviations (the value itself for var and std, the product of the two spreads for cov, 1 for corr) and, beside it, n
 * times the size of the values times the other side's spread: the server takes each deviation from a mean that is a Float64, so
 * values far from zero and close to each other lose that many digits (spec §17). The bound is set a margin above the largest
 * difference measured over the long run (`statistics`), which the differential test prints: over the reductions of 20 000 seeds,
 * on the embedded engine, 26.8.49.6 and 26.11.4.11 alike, 12 070 statistics, 5 704 of them compared exactly, and the largest
 * difference of the rest 7.4e-17 of their size. The bound is about thirty times that.
 */
export { STATISTIC_TOLERANCE };
/** Stated relative error tolerance for approximate reductions (`nunique({ approx })`, `quantile({ approx })`, A18). */
export const APPROX_TOLERANCE = 0.05;
/** The largest difference seen between a server's statistic and the reference's, relative to its size, over this process. */
export const statistics = { compared: 0, exact: 0, largest: 0 };

function sameCell(text: string | null, v: Value, ty: Ty, reduced = false, floats?: Answer["floats"], record = false, approx = false, fastMath = false): boolean {
  if (text === null || v === null) return text === null && v === null;
  if (approx && ty.kind === "int") {
    const got = BigInt(text);
    const want = v as bigint;
    if (want === 0n) return got === 0n;
    const diff = got >= want ? got - want : want - got;
    return Number(diff) <= Math.max(1, Math.ceil(APPROX_TOLERANCE * Number(want < 0n ? -want : want)));
  }
  if (ty.kind === "array") {
    const item = ty.item!;
    const vals = v as readonly Value[];
    if (item.kind === "float") {
      if (!text.startsWith("[") || !text.endsWith("]")) return false;
      const inner = text.slice(1, -1);
      const parts = inner === "" ? [] : inner.split(",");
      if (parts.length !== vals.length) return false;
      return parts.every((part, i) => sameCell(part === "NULL" ? null : part, vals[i]!, item, reduced, undefined, false, false, fastMath));
    }
    return text === serverText(v, ty);
  }
  if (ty.kind !== "float") return text === serverText(v, ty);
  const parsed = text === "nan" ? NaN : text === "inf" ? Infinity : text === "-inf" ? -Infinity : Number(text);
  const got = ty.bits === 32 ? Math.fround(parsed) : parsed;
  const want = v as number;
  if (approx) {
    if (Number.isNaN(got) || Number.isNaN(want)) return Number.isNaN(got) && Number.isNaN(want);
    if (got === want) return true;
    return Number.isFinite(got) && Number.isFinite(want) && Math.abs(got - want) <= APPROX_TOLERANCE * Math.max(1, Math.abs(got), Math.abs(want));
  }
  const size = floats?.rounded.get(want);
  if (floats && Number.isFinite(want) && (size !== undefined || floats.exact.has(want))) {
    if (record) statistics.compared++;
    if (size === undefined) {
      if (record) statistics.exact++;
      return got === want && (reduced || Object.is(got, want));
    }
    if (!Number.isFinite(got)) return false;
    const difference = got === want ? 0 : size === 0 ? Infinity : Math.abs(got - want) / size;
    if (record) statistics.largest = Math.max(statistics.largest, difference);
    return difference <= STATISTIC_TOLERANCE;
  }
  return sameFloat(got, want, reduced, fastMath ? FAST_MATH_TOLERANCE : TOLERANCE);
}

const printed = (row: readonly Value[], answer: Answer): string => answer.columns.map(({ type }, i) => (row[i] === null ? "NULL" : type.kind === "float" ? show(row[i]) : JSON.stringify(serverText(row[i]!, type)))).join(", ");

/** What differs between the server's rows and the interpreter's, or nothing. */
export function compare(server: readonly Row[], answer: Answer): string | undefined {
  if (answer.failure) return `the reference says the query fails with error ${answer.failure.code} (${answer.failure.why}), and the server answers ${server.length} rows`;
  const names = answer.columns.map((col) => col.name);
  const both = (): string => `\n  server:    ${server.map((row) => `(${names.map((name) => (row[name] === null ? "NULL" : JSON.stringify(row[name]))).join(", ")})`).join(" ")}\n  reference: ${answer.rows.map((row) => `(${printed(row, answer)})`).join(" ")}`;
  if (server.length !== answer.rows.length) return `the server gives ${server.length} rows and the reference ${answer.rows.length}${both()}`;
  if (server.length === 0) return undefined;
  // A result row is an object, and JavaScript lists its integer-like keys first: the order of names is compared only where it survived.
  const got = Object.keys(server[0]!);
  const ordered = !names.some((name) => /^\d+$/.test(name));
  if (JSON.stringify(ordered ? got : [...got].sort()) !== JSON.stringify(ordered ? names : [...names].sort())) return `the server's columns are ${JSON.stringify(got)} and the reference's ${JSON.stringify(names)}`;
  // Rows the order does not separate may come either way round: each run of them is compared as a multiset.
  for (let from = 0; from < server.length; ) {
    let to = from + 1;
    while (to < server.length && (answer.ranks === null || answer.ranks[to] === answer.ranks[from])) to++;
    const left = server.slice(from, to);
    for (const row of answer.rows.slice(from, to)) {
      const at = left.findIndex((candidate) => answer.columns.every((col, i) => sameCell(candidate[col.name] ?? null, row[i]!, col.type, col.reduced, answer.floats, false, col.approx === true, col.fastMath === true)));
      if (at >= 0) answer.columns.forEach((col, i) => sameCell(left[at]![col.name] ?? null, row[i]!, col.type, col.reduced, answer.floats, true, col.approx === true, col.fastMath === true));
      if (at < 0) return `the reference has the row (${printed(row, answer)})${answer.ranks ? ` at ${from === to - 1 ? `position ${from}` : `positions ${from} to ${to - 1}`}` : ""}, and the server does not${both()}`;
      left.splice(at, 1);
    }
    from = to;
  }
  return undefined;
}

// ---- running a case -----------------------------------------------------------------------------

export type Verdict =
  | { readonly kind: "agree" }
  /** The interpreter named something the spec leaves open, so there is nothing to hold the compiler to. */
  | { readonly kind: "open"; readonly why: readonly string[] }
  | { readonly kind: "disagree"; readonly what: string; readonly sql: string };

/** The plan as the interpreter is given it: parsed from its canonical bytes, so nothing but data crosses over. */
export function planData(c: Case): Plan {
  reached.add("Frame.toIR");
  return JSON.parse(canonicalize(frameOf(c).toIR())) as Plan;
}

const refCache = new WeakMap<Case, Answer>();
const refExactCache = new WeakMap<Case, Answer>();

/**
 * What the reference says a case means. A parameter set when the plan runs is a parameter that is bound, and one
 * omitted then is one that is omitted (S26): the interpreter is handed both as bindings, and knows no flag.
 */
export function reference(c: Case, watch?: Watch, exact = false): Answer {
  // As of the instant the server's query is compiled as of, so that a relative time is the same instant on both sides (§11.3).
  if (!watch) {
    const cache = exact ? refExactCache : refCache;
    const hit = cache.get(c);
    if (hit) {
      reached.add("Frame.toIR");
      return hit;
    }
    const answer = interpret(planData(c), new Map([[`${DATABASE}.${c.table}`, asFramed(c)]]), new Map([...bindingsOf(c), ...bindingsOf(c, true)]), undefined, exact, REFERENCE_NOW_NS);
    cache.set(c, answer);
    return answer;
  }
  return interpret(planData(c), new Map([[`${DATABASE}.${c.table}`, asFramed(c)]]), new Map([...bindingsOf(c), ...bindingsOf(c, true)]), watch, exact, REFERENCE_NOW_NS);
}

export interface CompiledCase {
  readonly frame: ReturnType<typeof frameOf>;
  readonly compiled: ReturnType<ReturnType<typeof frameOf>["sql"]>;
  readonly params: Record<string, unknown>;
}

/** An engine with the generated tables in it. */
export class Lab {
  readonly engine: Engine;
  readonly database: string;
  readonly #loaded = new Map<string, string>();
  readonly #loadedSchema = new Map<string, string>();
  readonly #loadedCase = new Map<string, Pick<Case, "table" | "columns" | "rows">>();
  readonly #compiled = new WeakMap<Case["steps"], WeakMap<Case["columns"], Map<string, CompiledCase>>>();
  /** How many queries have been sent. */
  queries = 0;
  /** The cases a known limit of the server let through, by its issue (`LIMITS`): counted, and printed by the tests. */
  readonly limited = new Map<string, number>();
  #oldAnalyzerOff: boolean | undefined;

  /**
   * Whether the server has the old analyzer and this run turns it off: `enable_analyzer` is not obsolete there, as it is from
   * 26.9 and on the embedded engine, and the run's own value of it is 0. Asked of the server once, through the run's profile.
   */
  /** Whether `sql`, sent again under `settings`, gives what the reference gives. */
  #agreesUnder(settings: Readonly<Record<string, string>>, sql: string, params: Record<string, unknown>, c: Case, answer: Answer): boolean {
    const tail = Object.entries(settings).map(([name, value]) => `${name} = ${value}`).join(", ");
    let rows: Row[];
    try {
      rows = this.engine.query(`${sql} SETTINGS ${tail}`, params);
    } catch {
      return false;
    }
    const exact = answer.failure ? reference(c, undefined, true) : answer;
    return compare(rows, exact.failure ? answer : exact) === undefined;
  }

  get oldAnalyzerOff(): boolean {
    if (this.#oldAnalyzerOff === undefined) {
      const row = this.engine.query("SELECT value, is_obsolete FROM system.settings WHERE name = 'enable_analyzer'")[0];
      this.#oldAnalyzerOff = row?.["is_obsolete"] === "0" && row["value"] === "0";
    }
    return this.#oldAnalyzerOff;
  }

  constructor(engine: Engine = new Engine(), options: { readonly database?: string } = {}) {
    this.engine = engine;
    this.database = options.database ?? DATABASE;
    engine.create(this.database, { memory: true });
  }

  /** Compiles a case against this lab's database, memoizing by (steps, columns, table) when no custom rewrite rules are active. */
  compile(c: Case, options: { readonly rewrites?: boolean } = {}): CompiledCase {
    const cacheable = options.rewrites !== false && testing.rules === undefined;
    if (cacheable) {
      const hit = this.#compiled.get(c.steps)?.get(c.columns)?.get(c.table);
      if (hit) {
        reached.add("Frame.sql");
        if (hit.compiled.unbound.length) reached.add("presence flags");
        return hit;
      }
    }
    const frame = frameOf(c, this.database);
    const compiled = frame.sql({ now: REFERENCE_NOW, ...(options.rewrites === false ? { rewrites: false } : {}) });
    reached.add("Frame.sql");
    const required = compiled.unbound.filter((p) => p.required);
    if (required.length) throw new Error(`unbound: ${required.map((p) => p.name).join(", ")}`);
    if (compiled.unbound.length) reached.add("presence flags");
    // An optional parameter the plan was compiled without is sent as omitted, unless the case sets it: its flag, and its value.
    const params = { ...wireParams(compiled), ...setParams(frame, sentOf(c)) };
    const entry: CompiledCase = { frame, compiled, params };
    if (cacheable) {
      let byCols = this.#compiled.get(c.steps);
      if (!byCols) this.#compiled.set(c.steps, (byCols = new WeakMap()));
      let byTable = byCols.get(c.columns);
      if (!byTable) byCols.set(c.columns, (byTable = new Map()));
      byTable.set(c.table, entry);
    }
    return entry;
  }

  /** The case's table, on the engine. A table of that name with other contents is replaced. */
  load(c: Pick<Case, "table" | "columns" | "rows">): void {
    if (this.#loadedCase.get(c.table) === c) return;
    const key = show([c.columns, c.rows]);
    if (this.#loaded.get(c.table) === key) {
      this.#loadedCase.set(c.table, c);
      return;
    }
    const name = `${tick(this.database)}.${tick(c.table)}`;
    const schema = c.columns.map(([column, type]) => `${tick(column)} ${type}`).join(", ");
    if (this.#loadedSchema.get(c.table) === schema) {
      this.engine.exec(`TRUNCATE TABLE ${name}`);
    } else {
      if (this.#loaded.has(c.table)) this.engine.exec(`DROP TABLE ${name}`);
      this.engine.exec(`CREATE TABLE ${name} (${schema}) ENGINE = Memory`);
      this.#loadedSchema.set(c.table, schema);
    }
    const types = c.columns.map(([, type]) => parseType(type));
    // A NULL of a number is made over a column, not written, so that a value stays stored under it (`underNull`): the rows are a
    // `values` table of each value and whether it is NULL. (Not a UNION ALL of constants: the server gives -0 and 0 so joined
    // as the first of them twice.) Non-UTC time columns travel through `values()` as UTC and convert with `toTimeZone` in SELECT,
    // avoiding a ClickHouse 26.8 bug where `values()` re-parses wall-clock text across DST fall-back transitions.
    const quoted = (text: string): string => text.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const utcLoad = types.map((ty) => {
      if (ty.kind !== "time") return null;
      const tz = zoneOf(ty);
      if (!tz || tz === "UTC") return null;
      const base = ty.text.startsWith("DateTime64") ? `DateTime64(${ty.scale}, 'UTC')` : "DateTime('UTC')";
      return { tz, valueType: ty.nullable ? `Nullable(${base})` : base, loadTy: { ...ty, text: base } };
    });
    const under = types.map((ty, i) => {
      const text = underNull(ty);
      return text === null ? null : cellSql(text, utcLoad[i] ? utcLoad[i]!.loadTy : ty);
    });
    const rows = tableData(c).rows.map(
      (row) =>
        `(${row
          .map((cell, i) => {
            const loadTy = utcLoad[i] ? utcLoad[i]!.loadTy : types[i]!;
            return under[i] === null
              ? cellSql(cell, loadTy)
              : `${cell === null ? under[i] : cellSql(cell, loadTy)}, ${cell === null ? 1 : 0}`;
          })
          .join(", ")})`,
    );
    if (rows.length) {
      const structure = c.columns
        .map(([, type], i) => {
          if (under[i] !== null) return `v${i} ${quoted(utcLoad[i] ? utcLoad[i]!.loadTy.text : types[i]!.text)}, n${i} UInt8`;
          return utcLoad[i] ? `v${i} ${quoted(utcLoad[i]!.valueType)}` : `v${i} ${quoted(type)}`;
        })
        .join(", ");
      const sel = types
        .map((_, i) => {
          const val = utcLoad[i] ? `toTimeZone(v${i}, '${utcLoad[i]!.tz}')` : `v${i}`;
          return under[i] === null ? val : `if(n${i} = 1, NULL, ${val})`;
        })
        .join(", ");
      this.engine.exec(`INSERT INTO ${name} SELECT ${sel} FROM values('${structure}', ${rows.join(", ")})`);
    }
    this.#loaded.set(c.table, key);
    this.#loadedCase.set(c.table, c);
  }

  /**
   * One case, both ways. `mutate` stands in for a compiler bug: it rewrites the SQL before it is sent.
   * Throws where the case is not a plan; a query the server refuses is a disagreement, not an error.
   */
  check(c: Case, mutate: (sql: string) => string = (sql) => sql, options: { readonly rewrites?: boolean } = {}): Verdict {
    const { compiled, params } = this.compile(c, options);
    const answer = reference(c);
    if (answer.unspecified.length || answer.indeterminate.length) return { kind: "open", why: [...answer.unspecified, ...answer.indeterminate] };
    const sql = mutate(compiled.sql);
    this.load(c);
    let rows: Row[];
    try {
      this.queries++;
      rows = this.engine.query(sql, params);
    } catch (error) {
      // Where the spec says the query fails, the server is held to failing with the error it names (S13).
      // Under precise_float_parsing = 0 (compatibility=25.5), string->float parse errors raise Code 6 instead of Code 72.
      const said = String(error).split("\n")[0]!;
      if (answer.failure) {
        const expected = answer.failure.code === 72 ? "(?:6|72)" : String(answer.failure.code);
        if (new RegExp(`Code: ${expected}\\b`).test(said)) return { kind: "agree" };
      }
      // A known limit lets the case through only where its own signature matches and the same statement, sent again with the
      // settings that do not show it, agrees: a defect of the compiler that is also wrong there still shows.
      const limit = LIMITS.find((known) => known.applies(this, c, said));
      if (limit && this.#agreesUnder(limit.otherwise, sql, params, c, answer)) {
        this.limited.set(limit.issue, (this.limited.get(limit.issue) ?? 0) + 1);
        return { kind: "agree" };
      }
      return { kind: "disagree", what: `the server refuses it: ${said.slice(0, 300)}`, sql };
    }
    // S13 is "exact, or the query fails with the server's overflow error": a server that answers is held to the exact answer. It
    // cannot give one where the value past the type is itself an output, so there it is still held to failing.
    const exact = answer.failure ? reference(c, undefined, true) : answer;
    const what = compare(rows, exact.failure ? answer : exact);
    return what ? { kind: "disagree", what, sql } : { kind: "agree" };
  }
}

// ---- wrong rewrites --------------------------------------------------------------------------------
//
// Rules of pass 2 that are wrong on purpose (issue #35), for the tests to show that each is caught: by the kernel, where it changes
// what no result-preserving rewrite can change, or by the differential run (L3), where it changes only the rows.

/** The right side's columns of a join as the join names them, each with its name on the right side (S9). */
function rightNames(join: Extract<PlanNode, { kind: "join" }>, context: Context): ReadonlyMap<string, string> {
  const left = new Set(context.names(join.left));
  return new Map(context.names(join.right).filter((name) => !join.on.includes(name)).map((name) => [left.has(name) ? name + join.rightSuffix : name, name]));
}

/** A predicate with each column read by the name `names` gives it. */
function renamedFor(predicate: Node, names: ReadonlyMap<string, string>): Node {
  const copy = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(copy);
    const node = value as { kind?: string; name?: string };
    if (node.kind === "col" && names.has(node.name!)) return { ...node, name: names.get(node.name!) };
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copy(part)]));
  };
  return copy(predicate) as Node;
}

/** The predicates of a filter after a left join that read only the right side, each as it reads there. */
function rightOfLeft(filter: Extract<PlanNode, { kind: "filter" }>, join: Extract<PlanNode, { kind: "join" }>, context: Context): (readonly [number, Node])[] {
  if (join.how !== "left") return [];
  const names = rightNames(join, context);
  return filter.predicates.flatMap((predicate, i) => {
    const read = reads(predicate);
    return read && read.size && [...read].every((name) => names.has(name)) ? [[i, renamedFor(predicate, names)] as const] : [];
  });
}

export const WRONG_REWRITES: Readonly<Record<string, Rule>> = {
  /** Keeps the schema, the roles and the ledger, and changes the rows: a left row whose matches the predicate refused comes back with NULLs. */
  "into the right side of a left join": (filter, join, context) => {
    const right = rightOfLeft(filter, join, context);
    return right.length ? { left: [], right } : undefined;
  },
  /** The rows can be right, where the predicate refuses NULL, and the schema is not: the right side's columns are no longer nullable. */
  "into the right side of a left join, which becomes inner": (filter, join, context) => {
    const right = rightOfLeft(filter, join, context);
    return right.length ? { left: [], right, how: "inner" } : undefined;
  },
  /**
   * Moves what reads the left side into it whether or not it can fail (S13): the rows are the same, and the kernel lets it through,
   * but a predicate that can fail now meets rows the join removes, and a query that answered can fail (test/rewrite.test.ts).
   */
  "a predicate that can fail, into the left side of an inner join": (filter, join, context) => {
    if (join.how !== "inner") return undefined;
    const left = new Set(context.names(join.left));
    const moved = filter.predicates.flatMap((predicate, i) => ((read) => (read && [...read].every((name) => left.has(name)) ? [i] : []))(reads(predicate)));
    return moved.length ? { left: moved, right: [] } : undefined;
  },
  /** A predicate on the right side moved to the left, where its columns are not: the plan the kernel is given does not bind. */
  "into the wrong side": (filter, join, context) => {
    const names = rightNames(join, context);
    const wrong = filter.predicates.flatMap((predicate, i) => ((read) => (read && read.size && [...read].every((name) => names.has(name)) ? [i] : []))(reads(predicate)));
    return wrong.length ? { left: wrong, right: [] } : undefined;
  },
};

// ---- known limits of a server ----------------------------------------------------------------------
//
// What a server does that chdf does not route around, named in spec §17 and let through here exactly and no wider. Unlike
// KNOWN, the generator draws these cases: each depends on the server and its settings, not on the plan, and on every other
// engine the same case is held as any other is. test/reference.test.ts holds the smallest case of each to still failing so
// where the limit applies, and to agreeing where it does not.

export interface Limit {
  readonly issue: string;
  readonly title: string;
  /** Whether a refusal the server gave for a case is this limit: its own signature, all of it. */
  readonly applies: (lab: Lab, c: Case, said: string) => boolean;
  /** Settings under which the server does not show the limit: the same statement sent with them must agree with the reference. */
  readonly otherwise: Readonly<Record<string, string>>;
  readonly case: Case;
}

export const LIMITS: readonly Limit[] = [
  {
    issue: "#162",
    title: "on a server with the old analyzer, run with it off, a filter that folds to false is carried into the stage that only moves a table's columns, where a column named 0 is taken for it: error 59 where that column's type cannot be a filter",
    // The server names the type of the column it took for the filter: that case's column 0, and no other.
    applies: (lab, c, said) => {
      const zero = c.columns.find(([name]) => name === "0");
      return lab.oldAnalyzerOff && zero !== undefined && /\bCode: 59\b/.test(said) && said.includes(`Invalid type for filter in WHERE: ${zero[1]}.`);
    },
    otherwise: { enable_analyzer: "1" },
    // A comparison of two values, which the server folds to false. (A null test no longer folds: it is over toNullable, decision 0040.)
    case: { table: "limit_162", columns: [["0", "String"], ["n", "Float32"]], rows: [["a", 1.5]], steps: [{ verb: "filter", predicates: [{ x: "call", method: "eq", on: { x: "lit", value: 1, type: "UInt8" }, args: [{ x: "lit", value: 2, type: "UInt8" }] }] }] },
  },
];

// ---- what is known to disagree --------------------------------------------------------------------
//
// One more stands beside this list, because it touches too many plans to be avoided: `bool-as-uint8`,
// held by `allowances` above and by its own test. A comparison, a NULL test, isIn, and, or and not are
// typed Bool by the contracts and by the library, and the server gives UInt8: 1 and 0 where a Bool
// column gives true and false. An empty isIn, written or bound, arrives UInt8 too: it is a parameter sent empty (decision 0040).
//
// One more is the server's and not here, because no plan shows it: #130. The server rewrites a chain of three or more
// equalities on one column into `IN`, which tells 0 from -0, so `a = -0. OR a = 1 OR a = 2` is 0 for a 0 (decision 0036).
// It rewrites the chain only as the server reads it flat, and the compiler writes every `or` as two operands in
// parentheses, which it does not rewrite: test/engine.test.ts pins both, so a server that starts to flatten shows there.
//
// Where the compiler's SQL on the server and the reference interpreter give different answers, and
// the fix is not small and obvious. Each entry is a finding for the owner to file, shrunk to its
// smallest case. The list is closed both ways (test/reference.test.ts): every entry must still
// disagree exactly as pinned, and the generated sample must not disagree anywhere else. The
// generator avoids what `avoid` matches, which is how the sample stays clean while an entry stands.
// The tests run on more than one server (the conformance matrix), and a server may have mended
// what an entry pins. Such an entry says from which version (`until`), as measured, and is held
// both ways there too: before that version the case disagrees as pinned, and from it on it agrees.

export interface Known {
  readonly id: string;
  /** The law, rule or section it concerns. */
  readonly rule: string;
  readonly title: string;
  /** Which side is wrong, and whether that is verified or inferred. */
  readonly read: string;
  /** Plans the generator does not draw while this stands. */
  readonly avoid: (c: Case) => boolean;
  readonly case: Case;
  /** What `check` says of the case. */
  readonly what: RegExp;
  /** The first server version, of those measured, that no longer has it. Without one the entry stands on every server. */
  readonly until?: readonly [number, number, number, number];
}

/** Whether a known disagreement stands on a server of this version: on every one, unless the entry names the version it is gone from. */
export function stands(known: Pick<Known, "until">, version: string): boolean {
  if (!known.until) return true;
  const have = version.split(".").map(Number);
  for (const [i, part] of known.until.entries()) {
    const mine = have[i] ?? 0;
    if (mine !== part) return mine < part;
  }
  return false;
}

/** Every expression of a case, with the type text of the columns it could name. */
function expressions(c: Case): X[] {
  const out: X[] = [];
  const walk = (x: X): void => {
    out.push(x);
    if (x.x === "is") walk(x.on);
    if (x.x === "when") {
      for (const [cond, val] of x.branches) walk(cond), walk(val);
      if (x.otherwise) walk(x.otherwise);
    }
    if (x.x === "lambda") walk(x.on), walk(x.body);
    if (x.x === "call") {
      walk(x.on);
      for (const arg of x.args) {
        if ("x" in arg) walk(arg);
        else if ("tuple" in arg) for (const el of arg.tuple) walk(el);
      }
    }
  };
  // Down the right side of each join too, which is a chain of its own and can be a join.
  const steps = (list: readonly Case["steps"][number][]): void => {
    for (const step of list) {
      if (step.verb === "filter") step.predicates.forEach(walk);
      if (step.verb === "selectAs" || step.verb === "assign") step.exprs.forEach(([, x]) => walk(x));
      if (step.verb === "agg" || step.verb === "resample") step.measures.forEach(([, x]) => walk(x));
      if (step.verb === "sortBy") step.keys.forEach((key) => typeof key.by !== "string" && walk(key.by));
      if (step.verb === "latestBy") step.orderBy.forEach((key) => typeof key.by !== "string" && walk(key.by));
      if (step.verb === "join") {
        step.where.forEach(walk);
        steps(step.right);
      }
      if (step.verb === "union") step.others.forEach(steps);
      if (step.verb === "asofJoin") {
        if (step.validateMatch) walk(step.validateMatch.valid);
        steps(step.right);
      }
    }
  };
  steps(c.steps);
  return out;
}

const calls = (c: Case, method: string): Extract<X, { x: "call" }>[] => expressions(c).filter((x): x is Extract<X, { x: "call" }> => x.x === "call" && x.method === method);

/** Whether a case raises a power so large or so small that it leaves Float64: |y log2 x| past 1000. */
function hugePower(c: Case): boolean {
  let huge = false;
  reference(c, (what, x, y) => (huge ||= what === "pow" && Number.isFinite(x) && Number.isFinite(y) && x !== 0 && Math.abs(y * Math.log2(Math.abs(x))) > 1000));
  return huge;
}

export const KNOWN: readonly Known[] = [
  {
    id: "pow-out-of-range",
    rule: "S14 (pow gives Float64)",
    title: "pow that overflows or underflows far enough comes back as garbage from the server",
    read: "Verified on ClickHouse 26.11.1.1 (embedded): pow(10., 1e18) is -inf, pow(1.5, -1e18) is 2.73594e-319, pow(1e21, -1e14) is 5e-324, where IEEE 754 gives inf, 0 and 0. The server is wrong; the lowering pow(a, b) is the obvious one. Inferred: its pow loses the exponent when y log2 x leaves the range of an integer. The generator stays below |y log2 x| = 1000, which is past every finite result. The server has mended it: the same three are wrong on the server images 26.8.49.6, 26.9.41.4 and 26.10.15.10, as on the embedded 26.11.1.1, and are inf, 0 and 0 on 26.11.1.2942, 26.11.2.4 and 26.11.4.11 (measured 2026-11-28, when the conformance matrix first ran this test on the newest release). The embedded engine is a build of 26.11 from before the first release.",
    avoid: (c) => calls(c, "pow").length > 0 && hugePower(c),
    case: { table: "known_pow", columns: [["x", "Float64"], ["y", "Float64"]], rows: [[10, 1e18]], steps: [{ verb: "selectAs", exprs: [["p", { x: "call", method: "pow", on: { x: "col", name: "x" }, args: [{ x: "col", name: "y" }] }]] }] },
    what: /^the reference has the row \("Infinity"\), and the server does not\n  server:    \("-inf"\)\n  reference: \("Infinity"\)$/,
    until: [26, 11, 1, 2942],
  },
];

/** What the differential sample is drawn with: nothing the spec leaves open, and nothing that is known to disagree. */
export function accepts(c: Case): boolean {
  if (KNOWN.some((known) => known.avoid(c))) return false;
  // The right side of a join is a chain over the same table: what is avoided in a chain is avoided there too.
  for (const step of c.steps) if (step.verb === "join" && step.right.length && KNOWN.some((known) => known.avoid({ ...c, steps: step.right }))) return false;
  const answer = reference(c);
  // Where the reference fails, a server may still answer, and is held to the exact answer (S13), which can reach what the failing
  // run never reached: so that is asked too, and a case open there is drawn again like any other.
  const open = (a: Answer): string[] => [...a.unspecified, ...a.indeterminate];
  const why = [...open(answer), ...(answer.failure ? open(reference(c, undefined, true)) : [])];
  for (const reason of new Set(why)) refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
  return why.length === 0;
}
/** How often `accepts` drew again, by reason. */
export const refusals = new Map<string, number>();

const drawn = new Map<string, Case>();
const accepted = new Map<string, Case | undefined>();
function cachedSample(id: string, make: () => Case): Case | undefined {
  if (accepted.has(id)) return accepted.get(id);
  let found = drawn.get(id);
  if (!found) drawn.set(id, (found = make()));
  const out = found.steps.length && accepts(found) ? found : undefined;
  accepted.set(id, out);
  return out;
}
/** The case of a seed, as the differential tests draw it. Drawn once: the tests share them. */
/** The reduction case of a seed (`reductionCase`), as the comparison accepts it, or none. */
export const reductionSample = (seed: number): Case | undefined => cachedSample(`reductions:${seed}`, () => reductionCase(seed));

/** The join case of a seed (`joinCase`), as the comparison accepts it, or none. */
export const joinSample = (seed: number): Case | undefined => cachedSample(`joins:${seed}`, () => joinCase(seed));

/** The numeric case of a seed (`numericCase`), as the comparison accepts it, or none. */
export const numericSample = (seed: number): Case | undefined => cachedSample(`numerics:${seed}`, () => numericCase(seed));

/** The A18 expression case of a seed (`exprCase`), as the comparison accepts it, or none. */
export const exprSample = (seed: number): Case | undefined => cachedSample(`exprs:${seed}`, () => exprCase(seed));

/** The T5 temporal built-in case of a seed (`temporalCase`), as the comparison accepts it, or none. */
export const temporalSample = (seed: number): Case | undefined => cachedSample(`temporals:${seed}`, () => temporalCase(seed));

/** The T2 resample case of a seed (`resampleCase`), as the comparison accepts it, or none. */
export const resampleSample = (seed: number): Case | undefined => cachedSample(`resamples:${seed}`, () => resampleCase(seed));

/** The T4 ordered-row case of a seed (`orderedRowCase`), as the comparison accepts it, or none. */
export const orderedRowSample = (seed: number): Case | undefined => cachedSample(`orderedRows:${seed}`, () => orderedRowCase(seed));

/** The T3e rolling-time-window case of a seed (`rollTimeCase`), as the comparison accepts it, or none. */
export const rollTimeSample = (seed: number): Case | undefined => cachedSample(`rollTimes:${seed}`, () => rollTimeCase(seed));

/** The J3 union case of a seed (`unionCase`), as the comparison accepts it, or none. */
export const unionSample = (seed: number): Case | undefined => cachedSample(`unions:${seed}`, () => unionCase(seed));

/** The J2 as-of join case of a seed (`asofCase`), as the comparison accepts it, or none. */
export const asofSample = (seed: number): Case | undefined => cachedSample(`asofs:${seed}`, () => asofCase(seed));

/** The V1 limitBy case of a seed (`limitByCase`), as the comparison accepts it, or none. */
export const limitBySample = (seed: number): Case | undefined => cachedSample(`limitBys:${seed}`, () => limitByCase(seed));

/** A case over a table of times (`TIME_TYPES`), where relative times are drawn most: `ago()` beside a time, and `last` (#229). */
export function timeSample(seed: number): Case {
  return sample(seed, { types: TIME_TYPES, tablePrefix: "ts_" }, "times");
}

export function sample(seed: number, options: Omit<Options, "accept"> = {}, key = ""): Case {
  const id = `${key}:${seed}`;
  let found = drawn.get(id);
  if (!found) drawn.set(id, (found = generateCase(seed, options, accepts)));
  return found;
}

// ---- mutants: compiler bugs a search must find ----------------------------------------------------

/** Where the parenthesis opened just before `from` closes. Quoted names and strings are skipped, as the server reads them. */
function closing(sql: string, from: number): number {
  let depth = 1;
  for (let i = from; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "`" || c === "'") {
      for (i++; sql[i] !== c; i++) if (sql[i] === "\\") i++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  throw new Error("unbalanced SQL");
}

/** Every call `name(…)` rewritten from its argument text. A name is matched only where no identifier runs into it. */
function rewriteCalls(sql: string, name: string, rewrite: (args: string) => string | undefined): string {
  let out = "";
  let at = 0;
  for (;;) {
    const found = sql.indexOf(`${name}(`, at);
    if (found < 0) return out + sql.slice(at);
    const open = found + name.length + 1;
    const end = closing(sql, open);
    const made = /[A-Za-z0-9_]/.test(sql[found - 1] ?? "") ? undefined : rewrite(sql.slice(open, end));
    out += sql.slice(at, found) + (made ?? sql.slice(found, open));
    at = made === undefined ? open : end + 1;
    // A call a window closes (#253): what takes its place is no aggregate unless it is a call itself, and then the window
    // closes that.
    if (made !== undefined && sql.startsWith(" OVER (", at) && !/\)$/.test(made)) at = closing(sql, at + " OVER (".length) + 1;
  }
}

/** Where the first argument of a call ends. */
function firstComma(args: string): number {
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if (c === "(") i = closing(args, i + 1);
    else if (c === "`" || c === "'") {
      for (i++; args[i] !== c; i++) if (args[i] === "\\") i++;
    } else if (c === ",") return i;
  }
  throw new Error("a call with one argument");
}

export interface Mutant {
  readonly id: string;
  /** The rule the bug breaks. */
  readonly rule: string;
  readonly bug: string;
  readonly mutate: (sql: string) => string;
  /**
   * Settings under which the bug changes no answer, as the server reads them: there the mutant is the compiler, and a search that
   * found it would be finding something that is not there. Under them the search is held to not finding it; elsewhere, to finding it.
   */
  readonly harmlessUnder?: Readonly<Record<string, string>>;
  /** The server version from which the bug changes no answer: from it on the search is held to not finding it, as under `harmlessUnder`. */
  readonly harmlessFrom?: readonly number[];
  /** The fewest rows any case that shows the bug can have, where that is more than the search's bound, and why. */
  readonly rows?: { readonly least: number; readonly why: string };
}

/** The S5 key of a float, as the printer writes it, taken back to its argument. */
const unkeyed = (args: string): string => args.replace(/toFloat32\(if\(isNaN\((.+?)\), nan, \1 \+ 0\)\)|if\(isNaN\((.+?)\), nan, \2 \+ 0\)/g, (_, a: string | undefined, b: string | undefined) => (a ?? b)!);
/** Each call of a function named `name`, with the S5 key taken out of its arguments: those after its parameters, where it has any. */
function unkeyedIn(sql: string, name: string, pairs = false): string {
  let out = "";
  let at = 0;
  for (let found = sql.indexOf(`${name}(`); found >= 0; found = sql.indexOf(`${name}(`, at)) {
    let open = found + name.length + 1;
    let end = closing(sql, open);
    if (sql[end + 1] === "(") [open, end] = [end + 2, closing(sql, end + 2)];
    const args = sql.slice(open, end);
    // Of a function of one or two arguments, a pair alone: the count of distinct pairs, not nunique's of values.
    const two = (() => { try { return firstComma(args) >= 0; } catch { return false; } })();
    out += sql.slice(at, open) + (!pairs || two ? unkeyed(args) : args);
    at = end;
  }
  return out + sql.slice(at);
}
/**
 * Each weighted average with what the printer writes round an integer taken off its two arguments: `toFloat64`, or the 256 bits it
 * is given under distinct. The function then takes each integer as its column has it.
 */
function narrowed(sql: string, name: string): string {
  const bare = (arg: string): string => {
    const open = /^to(?:Float64|U?Int256)\(/.exec(arg)?.[0].length;
    return open !== undefined && closing(arg, open) === arg.length - 1 ? arg.slice(open, -1) : arg;
  };
  return rewriteCalls(sql, name, (args) => {
    const comma = firstComma(args);
    return `${name}(${bare(args.slice(0, comma))}, ${bare(args.slice(comma + 2))})`;
  });
}
/**
 * Each result the printer brings back from 256 bits under its NULL (`broughtBack` in src/sql.ts), brought back as it stands:
 * `arrayMap(x -> if(isNull(x), NULL, toDecimalN(ifNull(x, 0), S)), [wide])[1]` as `toDecimalN(wide, S)`, those inside it too. A
 * scale is written `toUInt8(S)` there and here.
 */
function unmasked(sql: string): string {
  const head = /arrayMap\(_chdf_x -> if\(isNull\(_chdf_x\), NULL, toDecimal(128|256)\(ifNull\(_chdf_x, toDecimal256\(0, toUInt8\(\d+\)\)\), toUInt8\((\d+)\)\)\), \[/g;
  let out = "";
  let at = 0;
  for (let found = head.exec(sql); found; found = head.exec(sql)) {
    const open = found.index + found[0].length;
    let end = open;
    for (let depth = 1; depth > 0; end++) {
      const c = sql[end]!;
      if (c === "`" || c === "'") for (end++; sql[end] !== c; end++) if (sql[end] === "\\") end++;
      if (c === "[") depth++;
      if (c === "]") depth--;
    }
    out += `${sql.slice(at, found.index)}toDecimal${found[1]}(${unmasked(sql.slice(open, end - 1))}, toUInt8(${found[2]}))`;
    at = head.lastIndex = end + ")[1]".length;
  }
  const pass1 = out + sql.slice(at);
  // Also match inlined broughtBack: if(isNull(W), NULL, toDecimalN(ifNull(W, toDecimal256(0, toUInt8(P))), toUInt8(S)))
  return rewriteCalls(pass1, "if", (args) => {
    const c1 = firstComma(args);
    const cond = args.slice(0, c1);
    if (!cond.startsWith("isNull(") || !cond.endsWith(")")) return undefined;
    const wide = cond.slice("isNull(".length, -1);
    const rest = args.slice(c1 + 2);
    if (!rest.startsWith("NULL, toDecimal")) return undefined;
    const m = /^NULL, toDecimal(128|256)\(ifNull\((.*), toDecimal256\(0, toUInt8\(\d+\)\)\), toUInt8\((\d+)\)\)$/s.exec(rest);
    if (!m || m[2] !== wide) return undefined;
    return `toDecimal${m[1]}(${unmasked(wide)}, toUInt8(${m[3]}))`;
  });
}

const DISTINCT_PAIRS = ["covarSampStableDistinct", "covarPopStableDistinct", "corrStableDistinct", "avgWeightedDistinctOrNull"] as const;
const DISTINCT_ONE = ["sumDistinct", "avgDistinctOrNull", "quantileExactInclusiveDistinctOrNull", "varSampStableDistinct", "varPopStableDistinct", "stddevSampStableDistinct", "stddevPopStableDistinct"] as const;

export const MUTANTS: readonly Mutant[] = [
  // Decision 0041's lowerings.
  {
    id: "statistic-guard-dropped", rule: "S12", bug: "var, std, cov or corr without the count that makes fewer than ddof + 1 values NULL",
    mutate: (sql) => rewriteCalls(sql, "if", (args) => {
      const end = firstComma(args);
      return /^(count|countIf|uniqExact|uniqExactIf)\(/.test(args) && / >= [12]$/.test(args.slice(0, end)) && args.endsWith(", NULL") ? args.slice(end + 2, -6) : undefined;
    }),
  },
  { id: "ddof-exchanged", rule: "S12", bug: "the sample and the population variance exchanged", mutate: (sql) => sql.replace(/\b(var|stddev|covar)(Samp|Pop)Stable/g, (_, f: string, which: string) => `${f}${which === "Samp" ? "Pop" : "Samp"}Stable`) },
  { id: "joint-per-leaf", rule: "S21", bug: "the sample of cov or corr counted over one argument, not where both are present", mutate: (sql) => rewriteCalls(sql, "countIf", (args) => {
    const first = /^\(\((.+?)\) IS NOT NULL\) AND \(\(/s.exec(args)?.[1];
    return first === undefined ? undefined : `count(${first})`;
  }) },
  { id: "single-value-term-dropped", rule: "S3, S12", bug: "the population variance of one NaN or infinity as the server's own, which 26.8 gives as 0", mutate: (sql) => rewriteCalls(sql, "any", (args) => (/ \* 0$/.test(args) ? "0" : undefined)), harmlessFrom: [26, 11] },
  { id: "rank-numbered", rule: "§5.3 ranks", bug: "rank as rowNumber: tied rows take places one by one", mutate: (sql) => sql.replace(/\brank\(\) OVER/g, "row_number() OVER") },
  { id: "frame-whole", rule: "S17", bug: "a running or rolling reduction over every row of its partition, not the rows up to the row", mutate: (sql) => sql.replace(/ ROWS BETWEEN (?:UNBOUNDED|\d+) PRECEDING AND CURRENT ROW\)/g, " ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)") },
  { id: "frame-one-short", rule: "S17", bug: "a window of n rows over n − 1 of them", rows: { least: 5, why: "a window of rows needs a total order, which the generator draws only after a grouping proves one: the shrinker keeps the n it drew, and n groups, the nth of a value apart, take that many rows and more" }, mutate: (sql) => sql.replace(/ ROWS BETWEEN (\d+) PRECEDING AND CURRENT ROW\)/g, (_, n: string) => ` ROWS BETWEEN ${Math.max(0, Number(n) - 1)} PRECEDING AND CURRENT ROW)`) },
  { id: "window-partition-dropped", rule: "S17", bug: "a window over every row of its stage, its partition left out", mutate: (sql) => {
    let out = "";
    let at = 0;
    for (let found = sql.indexOf(" OVER (PARTITION BY ", at); found >= 0; found = sql.indexOf(" OVER (PARTITION BY ", at)) {
      out += `${sql.slice(at, found)} OVER ()`;
      at = closing(sql, found + " OVER (".length) + 1;
    }
    return out + sql.slice(at);
  } },
  { id: "min-count-strict", rule: "S4", bug: "sum({ minCount: k }) NULL at k values, not below them", mutate: (sql) => sql.replace(/ >= (\{_chdf_p\d+:UInt64\})/g, " > $1") },
  { id: "distinct-key-dropped", rule: "S5", bug: "a reduction under distinct over the bits of a float: -0 and 0, or two NaNs, are two values", rows: { least: 3, why: "both zeros and a value besides: over 0 and -0 alone every kernel under distinct gives one answer by the key and by the bits" }, mutate: (sql) => DISTINCT_ONE.reduce((text, name) => unkeyedIn(text, name), sql) },
  { id: "pair-key-dropped", rule: "S5", bug: "a reduction of two arguments under distinct over the bits of their floats", mutate: (sql) => unkeyedIn(DISTINCT_PAIRS.reduce((text, name) => unkeyedIn(text, name), sql), "uniqExact", true) },
  { id: "wavg-narrow", rule: "S14", bug: "wavg of integers multiplied in their own width, which wraps", mutate: (sql) => narrowed(narrowed(sql, "avgWeightedOrNull"), "avgWeightedDistinctOrNull") },
  { id: "lt-for-le", rule: "§5.4 comparisons", bug: "<= lowered as <", mutate: (sql) => sql.replaceAll(" <= ", " < ") },
  { id: "flag-unread", rule: "S26, §10", bug: "a presence flag beside an and that is not read: an omitted parameter restricts, by the value sent in its place", mutate: (sql) => sql.replace(/\{_chdf_set_\w+:UInt8\} = 0 OR /g, "1 = 0 OR ") },
  { id: "flag-forms-exchanged", rule: "S26, §10", bug: "beside an or, the form that belongs beside an and: an omitted parameter lets every row through", mutate: (sql) => sql.replace(/\{(_chdf_set_\w+):UInt8\} = 1 AND /g, "{$1:UInt8} = 0 OR ") },
  { id: "sum-null-guard", rule: "S4", bug: "sum without its NULL guard: NULL, not 0, over no values", mutate: (sql) => rewriteCalls(sql, "ifNull", (args) => (args.startsWith("sum(") && args.endsWith(", 0") ? args.slice(0, -3) : undefined)) },
  { id: "mean-null-guard", rule: "S4", bug: "mean as avg: NaN, not NULL, over no values, under distinct too", mutate: (sql) => sql.replaceAll("avgOrNull(", "avg(").replaceAll("avgDistinctOrNull(", "avgDistinct("), harmlessUnder: { aggregate_functions_null_for_empty: "1" } },
  { id: "floor-division", rule: "S14", bug: "/ lowered as integer division", mutate: (sql) => rewriteCalls(sql, "", (args) => (/^toFloat64\(.*\) \/ toFloat64\(.*\)$/s.test(args) ? `floor(${args})` : undefined)) },
  { id: "nulls-first", rule: "S2", bug: "NULLS LAST and NULLS FIRST exchanged", mutate: (sql) => sql.replace(/ NULLS (LAST|FIRST)/g, (_, where: string) => ` NULLS ${where === "LAST" ? "FIRST" : "LAST"}`) },
  { id: "limit-plus-one", rule: "§5.2 limit", bug: "LIMIT n + 1", mutate: (sql) => sql.replace(/ LIMIT (\d+)/g, (_, n: string) => ` LIMIT ${Number(n) + 1}`) },
  { id: "offset-plus-one", rule: "§5.2 limit", bug: "OFFSET n + 1", mutate: (sql) => sql.replace(/ OFFSET (\d+)/g, (_, n: string) => ` OFFSET ${Number(n) + 1}`) },
  { id: "count-rows", rule: "S3", bug: "x.count() lowered as count(): rows, not values", mutate: (sql) => rewriteCalls(sql, "count", (args) => (args === "" ? undefined : "count()")) },
  { id: "quantile-exclusive", rule: "S11", bug: "quantile as R-6 (quantileExactExclusive)", mutate: (sql) => sql.replaceAll("quantileExactInclusiveOrNull(", "quantileExactExclusiveOrNull(") },
  { id: "asc-for-desc", rule: "§5.2 sortBy", bug: "DESC lowered as ASC", mutate: (sql) => sql.replaceAll(" DESC NULLS ", " ASC NULLS ") },
  { id: "distinct-dropped", rule: "§5.2 distinct", bug: "DISTINCT not emitted", mutate: (sql) => sql.replaceAll("SELECT DISTINCT ", "SELECT ") },
  { id: "and-for-or", rule: "§5.4 booleans", bug: "or lowered as AND", mutate: (sql) => sql.replaceAll(" OR ", " AND ") },
  { id: "not-dropped", rule: "§5.4 booleans", bug: "not() not emitted", mutate: (sql) => sql.replaceAll("(NOT ", "(") },
  { id: "where-dropped", rule: "§5.3 where", bug: "a reduction's where not applied", mutate: (sql) => rewriteCalls(sql, "if", (args) => (args.endsWith(", NULL") ? args.slice(firstComma(args) + 2, -6) : undefined)) },
  { id: "drop-null-guard", rule: "S5", bug: "dropNull does not drop the NULL key", mutate: (sql) => sql.replace(/\((_chdf_\d+\.`(?:[^`\\]|\\.)*`) IS NOT NULL\)/g, "1") },
  // Decision 0045's lowerings.
  { id: "quotient-not-rounded", rule: "S13", bug: "a decimal quotient, or the mean or the wavg of a decimal, cut at its scale as the server's own quotient is, not rounded half away from zero", mutate: (sql) => rewriteCalls(sql, "round", (args) => (/^(\(toDecimal(128|256)\(|divideDecimal\()/.test(args) ? args.replace(/, \d+$/, "") : undefined)) },
  { id: "zero-divisor-unmasked", rule: "S13, S14", bug: "a decimal quotient, a decimal's mean, or the floordiv or mod of a float over the divisor as it stands: a zero is the server's error or an infinity, not NULL", mutate: (sql) => rewriteCalls(sql, "nullIf", (args) => (args.endsWith(", 0") ? args.slice(0, -3) : undefined)) },
  {
    id: "floordiv-toward-zero", rule: "S14", bug: "floordiv of a signed integer as the server's quotient, which rounds toward zero",
    mutate: (sql) => {
      let out = "";
      let at = 0;
      for (let found = sql.indexOf("intDivOrNull(", at); found >= 0; found = sql.indexOf("intDivOrNull(", at)) {
        const end = closing(sql, found + "intDivOrNull(".length) + 1;
        if (sql.startsWith(" - (sign(moduloOrZero(", end)) {
          out += sql.slice(at, end);
          at = closing(sql, end + " - (".length) + 1;
        } else {
          out += sql.slice(at, end);
          at = end;
        }
      }
      return out + sql.slice(at);
    },
  },
  {
    id: "mod-sign-of-dividend", rule: "S14", bug: "mod of a signed integer as the server's remainder, which has the dividend's sign",
    mutate: (sql) => {
      let out = "";
      let at = 0;
      for (let found = sql.indexOf("moduloOrNull(", at); found >= 0; found = sql.indexOf("moduloOrNull(", at)) {
        const end = closing(sql, found + "moduloOrNull(".length) + 1;
        if (sql.startsWith(" + ", end)) {
          const tail = sql.indexOf(" * (sign(moduloOrZero(", end + 3);
          if (tail >= 0) {
            out += sql.slice(at, end);
            at = closing(sql, tail + " * (".length) + 1;
            continue;
          }
        }
        out += sql.slice(at, end);
        at = end;
      }
      return out + sql.slice(at);
    },
  },
  { id: "float-whole-toward-zero", rule: "S14", bug: "floordiv and mod of a float by the quotient rounded toward zero", mutate: (sql) => sql.replace(/(?<!toInt256\()\bfloor\(/g, "trunc(") },
  {
    id: "decimal-int-rescaled", rule: "S27", bug: "a decimal compared with an integer as the server compares them: the integer brought to the decimal's scale in the decimal's width, which it can leave (#160)",
    mutate: (sql) => rewriteCalls(sql, "toInt256", (args) => {
      const part = /^(?:floor|ceil)\((.*)\)$/s.exec(args)?.[1];
      return part === undefined ? undefined : (/^toDecimal256\((.*), toUInt8\(\d+\)\)$/s.exec(part)?.[1] ?? part);
    }),
  },
  { id: "decimal-int-part-exchanged", rule: "S27", bug: "a decimal compared with an integer by the wrong whole part: its ceiling where its floor decides, and its floor for its ceiling", mutate: (sql) => sql.replace(/toInt256\((floor|ceil)\(/g, (_, part: string) => `toInt256(${part === "floor" ? "ceil" : "floor"}(`) },
  { id: "decimal-detour-dropped", rule: "S13, S27", bug: "the arithmetic, the comparison and the sum of decimals of 128 bits in their own width, where the server wraps or refuses: not in 256 bits", mutate: (sql) => sql.replaceAll("toDecimal256(", "toDecimal128(") },
  {
    id: "wavg-weights-of-every-row", rule: "S13, S21", bug: "wavg of a decimal over the sum of every weight, not of the weights whose value is present",
    // Target the weight guard directly inside sum(...) / sum(toDecimal256(...)), leaving inline exact()/quotient() guards untouched.
    mutate: (sql) => rewriteCalls(sql, "sum", (sumArgs) => {
      const strip = (s: string): string => rewriteCalls(s, "if", (args) => {
        const test = args.slice(0, firstComma(args));
        if (!/^(or\()?isNull\(/.test(test) || / = 0\)$/.test(test)) return undefined;
        const rest = args.slice(test.length + 2);
        const zero = rest.slice(0, firstComma(rest));
        return /^(toUInt8\(0\)|toDecimal\d+\(0, toUInt8\(\d+\)\))$/.test(zero) ? rest.slice(zero.length + 2) : undefined;
      });
      const next = strip(sumArgs);
      return next === sumArgs ? undefined : `sum(${next})`;
    }),
  },
  { id: "under-null-converted", rule: "S13", bug: "a result that can be NULL brought back to 128 bits as it stands: the server converts what it computed under the NULL, and a NULL operand fails the query where that is past them", mutate: unmasked },
  // One mutant for every conversion, because the SQL does not say which is which: `x.widen().neg()` and `neg` of a UInt64 are both negate(toInt128(x)).
  { id: "conversion-dropped", rule: "S14", bug: "a conversion not emitted: widen(), so the arithmetic wraps, and the one before a float, under pow and before neg (decisions/0026), so the server refuses or wraps", mutate: (sql) => sql.replace(/\bto(U?Int(16|32|64|128|256)|Float64)\(/g, "(") },
  // Decision 0050's lowering of a join.
  { id: "join-any", rule: "S7", bug: "a join with ANY strictness: a left row that meets a repeated key is there once", mutate: (sql) => sql.replaceAll(" ALL INNER JOIN ", " ANY INNER JOIN ").replaceAll(" ALL LEFT JOIN ", " ANY LEFT JOIN ") },
  { id: "join-sentinel-dropped", rule: "S8", bug: "the right columns of a left join as the server gives them: a row that met nothing has the type's default, not NULL, where join_use_nulls is 0", mutate: (sql) => sql.replace(/if\((_chdf_\d+\.`_chdf_seen`) = 1, (_chdf_\d+\.`_chdf_r\d+`), NULL\)/g, "$2"), harmlessUnder: { join_use_nulls: "1" } },
  { id: "join-float-bits", rule: "S6, S27", bug: "a float key compared by its bits: NaN meets NaN, and -0 does not meet 0", mutate: (sql) => sql.replace(/if\(isNaN\(([^()]+)\), NULL, \1 \+ 0\)/g, "$1") },
  { id: "join-null-safe-dropped", rule: "S6", bug: "nullsEqual not emitted: a NULL key meets nothing", mutate: (sql) => rewriteCalls(sql, "isNotDistinctFrom", (args) => `(${args.slice(0, firstComma(args))} = ${args.slice(firstComma(args) + 2)})`) },
  { id: "semi-keys-repeated", rule: "§5.2 join", bug: "a semi join with the right side's keys as they are, not distinct: a left row is there once for each match", mutate: (sql) => sql.replaceAll(" ALL INNER JOIN (SELECT DISTINCT ", " ALL INNER JOIN (SELECT ") },
  // A11b's: keys of two types, a condition on the left side, and NULL-safe keys that can meet nothing.
  { id: "join-left-condition-dropped", rule: "S6", bug: "a condition on the left side of a left, semi or anti join not emitted: a left row meets where it does not hold", mutate: (sql) => rewriteCalls(sql, "toUInt8", (args) => (args.startsWith("ifNull(") && args.endsWith(", 0)") ? "1" : undefined)) },
  { id: "join-float-truncated", rule: "S27", bug: "a float key beside an integer truncated to it: 0.5 meets 0", mutate: (sql) => rewriteCalls(sql, "accurateCastOrNull", (args) => `accurateCastOrNull(trunc(${args.slice(0, firstComma(args))})${args.slice(firstComma(args))})`) },
  { id: "join-meets-nothing-as-null", rule: "S6, S27", bug: "NULL-safe, a key that meets nothing taken for NULL: NaN meets NULL", mutate: (sql) => rewriteCalls(sql, "if", (args) => (/^(isNaN\(|\(trunc\(|\(isNotNull\()/.test(args) && /, [02], 1$/.test(args) ? "toUInt8(1)" : undefined)) },
  { id: "anti-sentinel-zero", rule: "S8", bug: "an anti join that keeps the rows whose mark is 0: where join_use_nulls is 1 a row that met nothing has NULL there, and is lost", mutate: (sql) => sql.replace(/\(NOT ifNull\((_chdf_\d+\.`_chdf_seen`) = 1, 0\)\)/g, "($1 = 0)"), harmlessUnder: { join_use_nulls: "0" } },
];
