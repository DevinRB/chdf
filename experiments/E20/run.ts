// E20: which SQL gives decimal arithmetic, the decimal quotient, whole division and a decimal beside an integer in a comparison
// what S13, S14 and S27 say, on every reference server.
//
//   node --no-warnings experiments/E20/run.ts                                            the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E20/run.ts     a server
//
// Every form of forms.ts, and beside it the operator as the server takes it, is asked over tables of two columns that hold every
// pair of the values below: the ends of each type, its ordinary values, ties and zeros. The columns are asked as they are and as
// Nullable, on a Memory and a MergeTree table, under every profile. The Nullable table holds every pair four times: as it is,
// with a NULL over the first value, over the second, and over both. The value stays stored under its NULL, as a table keeps what
// `nullIf` and `if` left there, and the server computes over it. What comes back is compared with the exact answer (forms.ts,
// in `bigint`). Rows that are due a value or a NULL are asked together, a row that is due a failed query is asked alone and has
// to fail, and a row whose answer 256 bits cannot hold is asked alone and what happens is written down.
// The database `e20` is created, and dropped first if it is there. Results go to results/<version>.json.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine, parseRows } from "../../dogfood/engine.ts";
import { arith, arithDue, arithType, compare, decimalDecimal, decimalInt, divide, fits, level, pastDigits, quotient, quotientDue, quotientPath, quotientScale, read, show, ty, whole, wholeDue, type Arg, type Due, type Num, type Rounding, type Ty } from "./forms.ts";

const only = process.env["E20_ONLY"]?.split(",");
const DECIMALS = ["Decimal(9, 2)", "Decimal(18, 4)", "Decimal(18, 18)", "Decimal(38, 10)", "Decimal(38, 38)", "Decimal(76, 20)"].map(ty);
const INTS = ["Int8", "Int32", "Int64", "UInt64", "Int128", "UInt128", "Int256", "UInt256"].map(ty);

// ---- inputs ------------------------------------------------------------------------------------------------------------------

const ten = (n: number): bigint => 10n ** BigInt(n);
/** The values a column of a type holds here, as units of its scale. */
function values(t: Ty): bigint[] {
  if (t.kind === "int") {
    const top = (1n << BigInt(t.mag)) - 1n;
    return t.signed ? [0n, 1n, -1n, 3n, 7n, -8n, top, -top - 1n] : [0n, 1n, 3n, 7n, 8n, top, top - 1n, 1n << BigInt(t.mag - 1)];
  }
  const digits = Number(/^Decimal\((\d+)/.exec(t.text)![1]);
  const s = t.scale;
  // 1.5 and -2.5, or 2 and -3 where there is no place for a half; 100.01 where the digits hold it, and a tenth of a unit of the first place where they do not.
  const half = s >= 1 ? [15n * ten(s - 1), -25n * ten(s - 1)] : [2n, -3n];
  const plain = digits - s >= 3 && s >= 2 ? 10001n * ten(s - 2) : ten(Math.max(s - 1, 0));
  // The ends: the most the digits name, and the least the storage holds, which is past them. A decimal of 38 digits has both ends
  // of its storage, since "exact as far as 128 bits" is about them. One of 76 has the most that 75 digits name as well: the
  // largest divisor `divideDecimal` is right for (README).
  const ends = t.width === 128 ? [ten(digits) - 1n, (1n << 127n) - 1n, -(1n << 127n)] : t.width === 256 ? [ten(75) - 1n, ten(76) - 1n, -(1n << 255n)] : [ten(digits) - 1n, -(1n << BigInt(t.width - 1))];
  // Only what the storage holds: 2.5 at 38 places is past the 128 bits of a Decimal(38, 38), and a conversion would wrap it.
  return [0n, ...half, plain, 1n, ...ends].filter((units) => fits(units, t.width));
}
/** A value of a type as SQL: an integer from its text, and a decimal from its units, which reaches past the digits the type names. */
const literal = (units: bigint, t: Ty): string => (t.kind === "int" ? `to${t.text}('${units}')` : `reinterpret(toInt${t.width}('${units}'), '${t.text}')`);

const db = new Engine();
const version = db.version();
const url = process.env["CHDF_ENGINE_URL"];
const embedded = !url;
interface Answer { readonly rows: Record<string, string | null>[]; readonly types: Record<string, string> }
/**
 * One statement. On a server it is a request of its own, so that several are under way at once: a run is some hundred thousand
 * statements, and one at a time they are most of an hour. The embedded engine answers in this process, one at a time.
 */
async function typed(sql: string, profile: Record<string, string>): Promise<Answer> {
  if (!url) return db.typed(sql, {}, profile);
  const query = new URLSearchParams({ default_format: "TabSeparatedWithNamesAndTypes", wait_end_of_query: "1", ...profile });
  const response = await fetch(`${url}/?${query}`, { method: "POST", body: sql });
  const text = await response.text();
  if (response.status !== 200 || response.headers.get("x-clickhouse-exception-code")) throw new Error(text.trim().slice(0, 400));
  const [header = "", types = "", ...lines] = text.replace(/\n$/, "").split("\n");
  const names = header.split("\t");
  return { rows: parseRows([header, ...lines].join("\n")), types: Object.fromEntries(types.split("\t").map((type, i) => [names[i]!, type])) };
}
/** `work` over every item, `AT_ONCE` of them under way at a time. */
const AT_ONCE = url ? 8 : 1;
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  }));
}
const oldAnalyzer = db.query("SELECT is_obsolete AS o FROM system.settings WHERE name = 'enable_analyzer'")[0]?.["o"] === "0";
/**
 * The profiles: the server's own settings; `decimal_check_overflow` off, which is what lets the server's own decimal arithmetic wrap;
 * `short_circuit_function_evaluation` off and forced, which decides whether the branch of an `if` that is not taken is computed;
 * every expression compiled at first sight; and the old analyzer where the server has it, alone and with the overflow check off.
 */
const PROFILES: readonly Record<string, string>[] = [
  {},
  { decimal_check_overflow: "0" },
  { short_circuit_function_evaluation: "disable" },
  { short_circuit_function_evaluation: "force_enable" },
  { min_count_to_compile_expression: "0" },
  ...(oldAnalyzer ? [{ enable_analyzer: "0" }, { enable_analyzer: "0", decimal_check_overflow: "0" }, { enable_analyzer: "0", short_circuit_function_evaluation: "disable" }] : []),
];
const label = (profile: Record<string, string>): string => Object.entries(profile).map(([k, v]) => `${k}=${v}`).join(",") || "defaults";

db.exec("DROP DATABASE IF EXISTS `e20`");
db.exec("CREATE DATABASE `e20`");
const ENGINES = [{ id: "Memory", sql: "Memory" }, { id: "MergeTree", sql: "MergeTree ORDER BY tuple()" }] as const;

/** `under`: the values stored under the row's NULLs, which are the pair's own. */
interface Row { readonly id: number; readonly a: bigint | null; readonly b: bigint | null; readonly under?: readonly [bigint, bigint] }
interface Pair {
  readonly a: Ty;
  readonly b: Ty;
  /** Every pair of values, and for the Nullable table each pair three times more: a NULL over the first value, the second, and both. */
  readonly rows: readonly Row[];
  readonly nulls: readonly Row[];
  /** [engine][nullable] */
  readonly tables: readonly (readonly [plain: string, nullable: string])[];
}
let made = 0;
const pairs = new Map<string, Pair>();
function pair(a: Ty, b: Ty): Pair {
  const key = `${a.text} | ${b.text}`;
  const found = pairs.get(key);
  if (found) return found;
  const rows: Row[] = [];
  for (const x of values(a)) for (const y of values(b)) rows.push({ id: rows.length, a: x, b: y });
  const nulls: Row[] = rows.flatMap((r, i) => [[null, r.b], [r.a, null], [null, null]].map(([x, y], j): Row => ({ id: rows.length + 3 * i + j, a: x!, b: y!, under: [r.a!, r.b!] })));
  const tables = ENGINES.map((engine) => {
    const make = (nullable: boolean): string => {
      const name = `t${made++}`;
      const type = (t: Ty): string => (nullable ? `Nullable(${t.text})` : t.text);
      db.exec(`CREATE TABLE \`e20\`.\`${name}\` (\`id\` UInt32, \`a\` ${type(a)}, \`b\` ${type(b)}) ENGINE = ${engine.sql}`);
      if (!nullable) db.exec(`INSERT INTO \`e20\`.\`${name}\` SELECT * FROM (${rows.map((r) => `SELECT ${r.id} AS id, ${literal(r.a!, a)} AS a, ${literal(r.b!, b)} AS b`).join(" UNION ALL ")})`);
      else {
        // The NULL is made over a column, not written: so the value stays stored under it.
        const all = [...rows, ...nulls];
        db.exec(`INSERT INTO \`e20\`.\`${name}\` SELECT id, if(an = 1, NULL, a) AS a, if(bn = 1, NULL, b) AS b FROM (${all.map((r) => `SELECT ${r.id} AS id, ${literal(r.under?.[0] ?? r.a!, a)} AS a, ${r.a === null ? 1 : 0} AS an, ${literal(r.under?.[1] ?? r.b!, b)} AS b, ${r.b === null ? 1 : 0} AS bn`).join(" UNION ALL ")})`);
        const kept = db.query(`SELECT count() AS n, countIf(isNull(a) OR isNull(b)) AS nulls, countIf(isNull(a) AND assumeNotNull(a) != ${literal(0n, a)}) + countIf(isNull(b) AND assumeNotNull(b) != ${literal(0n, b)}) AS under FROM \`e20\`.\`${name}\``)[0]!;
        const due = nulls.filter((r) => r.a === null && r.under![0] !== 0n).length + nulls.filter((r) => r.b === null && r.under![1] !== 0n).length;
        if (Number(kept["n"]) !== all.length || Number(kept["nulls"]) !== nulls.length || Number(kept["under"]) !== due) throw new Error(`${name}: the table does not hold its NULLs over their values: ${JSON.stringify(kept)}, where ${all.length} rows, ${nulls.length} with a NULL and ${due} values under one are due`);
      }
      return name;
    };
    return [make(false), make(true)] as const;
  });
  const out = { a, b, rows, nulls, tables };
  pairs.set(key, out);
  return out;
}

// ---- what is asked -----------------------------------------------------------------------------------------------------------

interface Form {
  readonly section: string;
  readonly op: string;
  readonly id: string;
  readonly proposed: boolean;
  /** The SQL over the two columns, or null where the pair is refused at plan compile. */
  readonly sql: (a: Arg, b: Arg) => string | null;
  /** What a row is due, or null where the pair has no such operation. */
  readonly due: (a: Num, ta: Ty, b: Num, tb: Ty) => Due | null;
  /** The digits after the point of what comes back: a decimal's scale, or 0 for an integer and a truth value. */
  readonly scale: (ta: Ty, tb: Ty) => number;
  /** The type that is due, where one is. */
  readonly type?: (ta: Ty, tb: Ty) => string | null;
  readonly pairs: readonly (readonly [Ty, Ty])[];
}

const dd = DECIMALS.flatMap((a) => DECIMALS.map((b) => [a, b] as const));
const di = DECIMALS.flatMap((a) => INTS.map((b) => [a, b] as const));
const id = INTS.flatMap((a) => DECIMALS.map((b) => [a, b] as const));
const mixed = [...dd, ...di, ...id];
const truth = (yes: boolean): Due => ({ value: { units: yes ? 1n : 0n, scale: 0 } });

const FORMS: Form[] = [];
for (const op of ["+", "-", "*"] as const) {
  const base = { section: "arithmetic", op, due: (a: Num, ta: Ty, b: Num, tb: Ty) => arithDue(op, a, ta, b, tb), scale: (ta: Ty, tb: Ty) => arithType(op, ta, tb)?.scale ?? 0, pairs: mixed };
  const type = (ta: Ty, tb: Ty): string | null => ((t) => t && `Decimal(${t.digits}, ${t.scale})`)(arithType(op, ta, tb));
  FORMS.push({ ...base, id: "proposed: in 128 bits, or in 256 and back", proposed: true, sql: (a, b) => arith(op, a, b), type });
  FORMS.push({ ...base, id: "as the server takes the two", proposed: false, sql: (a, b) => (arithType(op, a.ty, b.ty) ? `(${a.sql} ${op} ${b.sql})` : null) });
}
for (const rounding of ["half", "truncate"] as const satisfies readonly Rounding[]) {
  const op = rounding === "half" ? "/ half away from zero" : "/ truncated";
  const base = { section: "quotient", op, due: (a: Num, ta: Ty, b: Num, tb: Ty) => quotientDue(a, ta, b, tb, quotientScale(ta, tb), rounding), scale: quotientScale, pairs: mixed };
  const type = (ta: Ty, tb: Ty): string => `Nullable(Decimal(${Math.max(level(ta), level(tb)) === 2 ? 76 : 38}, ${quotientScale(ta, tb)}))`;
  FORMS.push({ ...base, id: "proposed: a guard digit, over nullIf", proposed: true, sql: (a, b) => quotient(a, b, quotientScale(a.ty, b.ty), rounding), type });
  // The server's own division has the dividend's scale, so an integer dividend is given the divisor's first.
  const plain = (a: Arg, b: Arg): string => `(${a.ty.kind === "int" ? `toDecimal${a.ty.mag <= 127 ? 128 : 256}(${a.sql}, ${b.ty.scale})` : a.sql} / ${b.sql})`;
  if (rounding === "truncate") FORMS.push({ ...base, id: "as the server divides the two", proposed: false, sql: plain });
  const decimal = (x: Arg): string => (x.ty.kind === "decimal" ? x.sql : `toDecimal${x.ty.mag <= 127 ? 128 : 256}(${x.sql}, 0)`);
  FORMS.push({ ...base, id: "divideDecimal as it stands", proposed: false, sql: (a, b) => (rounding === "half" ? `round(divideDecimal(${decimal(a)}, ${decimal(b)}, ${quotientScale(a.ty, b.ty) + 1}), ${quotientScale(a.ty, b.ty)})` : `divideDecimal(${decimal(a)}, ${decimal(b)}, ${quotientScale(a.ty, b.ty)})`) });
}
for (const op of ["floordiv", "mod"] as const) {
  const base = { section: "whole division", op, due: (a: Num, ta: Ty, b: Num) => wholeDue(op, a.units, b.units, ta), scale: () => 0, pairs: INTS.map((t) => [t, t] as const) };
  FORMS.push({ ...base, id: "proposed: the server's quotient, one less where the remainder has not the divisor's sign", proposed: true, sql: (a, b) => whole(op, a, b), type: (ta) => `Nullable(${ta.text})` });
  FORMS.push({ ...base, id: op === "floordiv" ? "intDivOrNull" : "moduloOrNull", proposed: false, sql: (a, b) => `${op === "floordiv" ? "intDivOrNull" : "moduloOrNull"}(${a.sql}, ${b.sql})` });
  FORMS.push({ ...base, id: op === "floordiv" ? "intDiv" : "modulo", proposed: false, sql: (a, b) => `${op === "floordiv" ? "intDiv" : "modulo"}(${a.sql}, ${b.sql})` });
  if (op === "mod") FORMS.push({ ...base, id: "positiveModulo", proposed: false, sql: (a, b) => `positiveModulo(${a.sql}, ${b.sql})` });
}
for (const [op, holds] of [["=", (c: number) => c === 0], ["!=", (c: number) => c !== 0], ["<", (c: number) => c < 0], ["<=", (c: number) => c <= 0], [">", (c: number) => c > 0], [">=", (c: number) => c >= 0]] as const) {
  const turned = ({ "=": "=", "!=": "!=", "<": ">", "<=": ">=", ">": "<", ">=": "<=" } as const)[op];
  // A decimal past 76 digits in its 256 bits is outside what the comparison is held to: its floor wraps. And two decimals of
  // different places, one of them of more than 38 digits, are left to the server, which rescales the side of fewer places in 256
  // bits: where that leaves them the comparison is held to nothing (README).
  const left = (a: Num, ta: Ty, b: Num, tb: Ty): boolean => {
    if (ta.kind !== "decimal" || tb.kind !== "decimal" || ta.scale === tb.scale || Math.max(level(ta), level(tb)) < 2) return false;
    const [few, more] = ta.scale < tb.scale ? [a, tb.scale - ta.scale] : [b, ta.scale - tb.scale];
    return !fits(few.units * ten(more), 256);
  };
  const base = { section: "comparison", op, due: (a: Num, ta: Ty, b: Num, tb: Ty): Due => ((ta.kind === "decimal" && pastDigits(a, ta)) || (tb.kind === "decimal" && pastDigits(b, tb)) || left(a, ta, b, tb) ? { any: true } : truth(holds(compare(a, b)))), scale: () => 0 };
  FORMS.push({ ...base, id: "proposed: a decimal beside an integer by its whole parts", proposed: true, pairs: [...di, ...id], sql: (a, b) => (a.ty.kind === "decimal" ? decimalInt(op, a, b) : decimalInt(turned, b, a)) });
  FORMS.push({ ...base, id: "proposed: two decimals in 76 digits where their scales differ", proposed: true, pairs: dd, sql: (a, b) => decimalDecimal(op, a, b) });
  FORMS.push({ ...base, id: "as the server compares the two", proposed: false, pairs: mixed, sql: (a, b) => `(${a.sql} ${op} ${b.sql})` });
}

// ---- the run -----------------------------------------------------------------------------------------------------------------

interface Example { readonly types: string; readonly a: string; readonly b: string; readonly due: string; readonly got: string; readonly where: string }
interface Cell {
  readonly section: string; readonly op: string; readonly form: string; readonly proposed: boolean;
  statements: number;
  /** Rows by what they were due and what came back. */
  readonly rows: Record<string, number>;
  readonly examples: Example[];
  /** The wrong rows by the two types. */
  readonly wrongBy: Record<string, number>;
  readonly types: Set<string>;
  /** The pairs refused at plan compile: a scale past the digits. */
  refused: number;
}
const cells = new Map<string, Cell>();
const started = Date.now();
const code = (error: unknown): string => `error ${/Code: (\d+)/.exec(String((error as Error).message ?? error))?.[1] ?? "?"}`;
const say = (due: Due): string => ("value" in due ? show(due.value) : "null" in due ? "NULL" : "fails" in due ? "a failed query" : "anything");

async function ask(form: Form): Promise<void> {
  const key = `${form.section}|${form.op}|${form.id}`;
  const cell: Cell = cells.get(key) ?? (cells.set(key, { section: form.section, op: form.op, form: form.id, proposed: form.proposed, statements: 0, rows: {}, examples: [], wrongBy: {}, types: new Set(), refused: 0 }), cells.get(key)!);
  const count = (what: string, n = 1): void => void (cell.rows[what] = (cell.rows[what] ?? 0) + n);
  await each(form.pairs, async ([ta, tb]) => {
    const p = pair(ta, tb);
    // A form is written from what the printer knows of its operands: their types, and whether they can be NULL.
    const arg = (name: "a" | "b", t: Ty, nullable: boolean): Arg => ({ sql: `_chdf_0.\`${name}\``, ty: t, nullable });
    const sqls = [false, true].map((nullable) => form.sql(arg("a", ta, nullable), arg("b", tb, nullable)));
    if (sqls[0] === null) {
      cell.refused++;
      return;
    }
    const scale = form.scale(ta, tb);
    const dueOf = (row: Row): Due => (row.a === null || row.b === null ? { null: true } : form.due({ units: row.a, scale: ta.scale }, ta, { units: row.b, scale: tb.scale }, tb)!);
    const example = (row: Row, got: string, where: string): void => {
      cell.wrongBy[`${ta.text}, ${tb.text}`] = (cell.wrongBy[`${ta.text}, ${tb.text}`] ?? 0) + 1;
      const shown = (v: bigint | null, under: bigint | undefined, t: Ty): string => (v === null ? `NULL over ${show({ units: under!, scale: t.scale })}` : show({ units: v, scale: t.scale }));
      if (cell.examples.length < 40) cell.examples.push({ types: `${ta.text}, ${tb.text}`, a: shown(row.a, row.under?.[0], ta), b: shown(row.b, row.under?.[1], tb), due: say(dueOf(row)), got, where });
    };
    const statement = (table: string, nullable: boolean, ids: readonly number[]): string => `SELECT _chdf_0.\`id\` AS \`id\`, ${sqls[nullable ? 1 : 0]} AS \`v\` FROM \`e20\`.\`${table}\` AS _chdf_0 WHERE _chdf_0.\`id\` IN (${ids.join(", ")}) ORDER BY \`id\``;
    /** One row alone: what came back, as the text to compare. */
    const alone = async (table: string, nullable: boolean, row: Row, profile: Record<string, string>): Promise<string> => {
      cell.statements++;
      try {
        const got = (await typed(statement(table, nullable, [row.id]), profile)).rows[0]?.["v"];
        return got === undefined ? "no row" : got === null ? "NULL" : got;
      } catch (error) {
        return code(error);
      }
    };
    const verdict = (row: Row, got: string): string => {
      const due = dueOf(row);
      if ("fails" in due) return got.startsWith("error") ? `fails as due (${got})` : `WRONG: ${got} where the query is due to fail`;
      if ("any" in due) return got.startsWith("error") ? `past 256 bits: ${got}` : "past 256 bits: an answer, no error";
      if (got.startsWith("error")) return "value" in due && due.orFails ? `fails where its guard digit passes 76 digits (${got})` : `WRONG: ${got}`;
      if ("null" in due) return got === "NULL" ? "right" : "WRONG: a value where NULL is due";
      if (got === "NULL" || got === "no row") return "WRONG: NULL where a value is due";
      try {
        return read(got, scale) === due.value.units ? "right" : "WRONG: another value";
      } catch {
        return "WRONG: another value";
      }
    };
    for (const [e, tables] of p.tables.entries()) {
      for (const nullable of [false, true]) {
        const table = tables[nullable ? 1 : 0];
        const rows = nullable ? [...p.rows, ...p.nulls] : p.rows;
        const together = rows.filter((row) => ((due) => ("value" in due && !due.orFails) || "null" in due)(dueOf(row)));
        const apart = rows.filter((row) => !together.includes(row));
        for (const [n, profile] of PROFILES.entries()) {
          const where = `${label(profile)} / ${ENGINES[e]!.id}${nullable ? " / Nullable" : ""}`;
          if (together.length) {
            cell.statements++;
            let got: Map<number, string> | undefined;
            try {
              const answer = await typed(statement(table, nullable, together.map((row) => row.id)), profile);
              got = new Map(answer.rows.map((r) => [Number(r["id"]), r["v"] === null ? "NULL" : r["v"]!]));
              const type = answer.types["v"]!;
              cell.types.add(`${ta.text}, ${tb.text} -> ${type.replace(/^Nullable\((.*)\)$/, "$1")}`);
              const want = form.type?.(ta, tb);
              if (want && type.replace(/^Nullable\((.*)\)$/, "$1") !== want.replace(/^Nullable\((.*)\)$/, "$1")) count(`WRONG TYPE: ${type} where ${want} is due`);
              if (want && /^Nullable/.test(want) && !/^Nullable/.test(type)) count(`WRONG TYPE: ${type} is not Nullable`);
            } catch {
              // One row of them failed the statement. A proposed form is asked row by row, to find which; another only once.
            }
            for (const row of together) {
              const text = got ? got.get(row.id) ?? "no row" : form.proposed || (n === 0 && e === 0) ? await alone(table, nullable, row, profile) : "error, with the rows that are due a value asked together";
              const v = text.startsWith("error,") ? `WRONG: ${text}` : verdict(row, text);
              count(v);
              if (v.startsWith("WRONG")) example(row, text, where);
            }
          }
          // A row due a failure is asked alone: on the Memory table as it is, under every profile for a proposed form. A row due
          // anything is asked once, to write down what happens.
          if (e === 0 && !nullable && (form.proposed || n === 0)) {
            for (const row of apart) {
              if (n > 0 && "any" in dueOf(row)) continue;
              const text = await alone(table, false, row, profile);
              const v = verdict(row, text);
              count(v);
              if (v.startsWith("WRONG")) example(row, text, where);
            }
          }
        }
      }
    }
  });
  process.stderr.write(`${form.section} ${form.op} ${form.id}: ${cell.statements} statements at ${((Date.now() - started) / 1000).toFixed(0)} s\n`);
}

for (const form of FORMS) if ((!only || only.includes(form.section)) && (form.proposed || !process.env["E20_PROPOSED"])) await ask(form);

// ---- reductions: the mean and the weighted average of decimals ------------------------------------------------------------

/**
 * The exact sum of a decimal column for a quotient: an input of up to 18 digits as the server sums it, in 38 digits, which no table
 * can fill; one of 19 to 38 digits in 76, and not brought back, since the quotient is; a wider one as the server sums it (S13).
 */
const total = (x: Arg): Arg => {
  const digits = Number(/^Decimal\((\d+)/.exec(x.ty.text)![1]);
  const wide = digits > 18;
  return { sql: `sum(${wide && digits <= 38 ? `toDecimal256(${x.sql}, ${x.ty.scale})` : x.sql})`, ty: ty(`Decimal(${wide ? 76 : 38}, ${x.ty.scale})`) };
};
/** The width of a reduction's result: 128 bits unless an input has more than 38 digits. */
const outOf = (...inputs: readonly Ty[]): 128 | 256 => (inputs.some((t) => level(t) === 2) ? 256 : 128);
/** A cell is a value, a NULL, or a NULL with a value stored under it. */
type Held = string | null | { readonly under: string };
interface Reduced { readonly id: string; readonly x: string; readonly w?: string; readonly rows: readonly (readonly [Held, Held])[] }
const MOST38 = "9999999999999999999999999999.9999999999";
const REDUCED: readonly Reduced[] = [
  { id: "no rows", x: "Decimal(18, 4)", w: "Int32", rows: [] },
  { id: "only NULL", x: "Decimal(18, 4)", w: "Int32", rows: [[null, "1"], [null, null]] },
  // 4.0003 / 3 is 1.33343…; weighted by 1, 2, 3 it is (1.0001 + 2.0004 + 6) / 6 = 1.50008…
  { id: "ordinary prices", x: "Decimal(18, 4)", w: "Int32", rows: [["1.0001", "1"], ["1.0002", "2"], ["2", "3"]] },
  // 0.0003 / 2 is a tie at the fifth place: 0.0002. Weighted by 1 and 1, the same tie.
  { id: "a tie", x: "Decimal(18, 4)", w: "Int32", rows: [["0.0001", "1"], ["0.0002", "1"]] },
  { id: "a tie below zero", x: "Decimal(18, 4)", w: "Int32", rows: [["-0.0001", "1"], ["-0.0002", "1"]] },
  // 0.0004 / 3 is 0.000133…: 0.0001, just below a tie when rounded at five places first (0.00013).
  { id: "below a tie", x: "Decimal(18, 4)", w: "Int32", rows: [["0.0001", "1"], ["0.0001", "1"], ["0.0002", "1"]] },
  { id: "a NULL on each side", x: "Decimal(18, 4)", w: "Int32", rows: [["1.5", "2"], [null, "100"], ["100", null], ["2.5", "2"]] },
  { id: "weights that sum to zero", x: "Decimal(18, 4)", w: "Int32", rows: [["1.5", "2"], ["2.5", "-2"]] },
  { id: "a decimal weight", x: "Decimal(18, 4)", w: "Decimal(18, 4)", rows: [["100.01", "0.5"], ["100.03", "1.5"]] },
  { id: "the ends of 18 digits", x: "Decimal(18, 4)", w: "Int64", rows: [["99999999999999.9999", "9223372036854775807"], ["99999999999999.9999", "9223372036854775807"], ["-99999999999999.9999", "1"]] },
  { id: "38 digits past a Float64", x: "Decimal(38, 10)", w: "Int32", rows: [["1000000000000000000000000000.1", "1"], ["1000000000000000000000000000.3", "2"]] },
  { id: "the top of 38 digits, twice", x: "Decimal(38, 10)", w: "Int32", rows: [["9999999999999999999999999999.9999999999", "1"], ["9999999999999999999999999999.9999999999", "1"]] },
  { id: "76 digits", x: "Decimal(76, 20)", w: "Int32", rows: [["12345678901234567890123456789012345678901234567890.00000000000000000001", "1"], ["0.00000000000000000002", "3"]] },
  // A NULL keeps what is stored under it, and the server multiplies it all the same: the product of the two largest values is
  // past 128 bits, and the row is no pair. 1.5 by 2 is what is left.
  { id: "NULLs over the largest values", x: "Decimal(38, 10)", w: "Decimal(38, 10)", rows: [[{ under: MOST38 }, MOST38], [MOST38, { under: MOST38 }], [{ under: MOST38 }, { under: MOST38 }], ["1.5", "2"]] },
  { id: "only NULLs over the largest values", x: "Decimal(38, 10)", w: "UInt128", rows: [[{ under: MOST38 }, "340282366920938463463374607431768211455"], [{ under: MOST38 }, { under: "340282366920938463463374607431768211455" }]] },
  { id: "NULLs over the largest of 76 digits", x: "Decimal(76, 20)", w: "Decimal(76, 20)", rows: [[{ under: "99999999999999999999999999999999999999999999999999999999.99999999999999999999" }, "99999999999999999999999999999999999999999999999999999999.99999999999999999999"], ["1.5", "2"]] },
];
interface Agg { readonly kernel: string; readonly id: string; readonly proposed: boolean; readonly sql: (x: Arg, w: Arg) => string | null }
const present = (x: Arg, w: Arg): Arg => ({ sql: `if(isNull(${x.sql}), NULL, ${w.sql})`, ty: w.ty });
const asDecimal = (w: Arg): Arg => (w.ty.kind === "decimal" ? w : { sql: `toDecimal${w.ty.mag <= 127 ? 128 : 256}(${w.sql}, 0)`, ty: ty(w.ty.mag <= 127 ? "Decimal(38, 0)" : "Decimal(76, 0)") });
const AGGS: readonly Agg[] = [
  // Neither the sum nor the count is typed as one that can be NULL: a sum over no value is the NULL of the server's own, with nothing under it.
  { kernel: "mean", id: "proposed: the exact sum over the count, as a quotient", proposed: true, sql: (x) => quotient(total(x), { sql: `count(${x.sql})`, ty: ty("UInt64") }, x.ty.scale, "half", outOf(x.ty)) },
  { kernel: "mean", id: "avg, as the server takes it", proposed: false, sql: (x) => `avgOrNull(${x.sql})` },
  {
    kernel: "wavg", id: "proposed: the exact sum of the products over the exact sum of the weights, as a quotient", proposed: true,
    sql: (x, w) => {
      const product = arith("*", x, w);
      const type = arithType("*", x.ty, w.ty);
      if (!product || !type) return null;
      return quotient(total({ sql: product, ty: ty(`Decimal(${type.digits}, ${type.scale})`) }), total(asDecimal(present(x, w))), x.ty.scale, "half", outOf(x.ty, w.ty));
    },
  },
  { kernel: "wavg", id: "avgWeighted, as the server takes it", proposed: false, sql: (x, w) => `avgWeightedOrNull(${x.sql}, ${w.sql})` },
];
const parse = (text: string, scale: number): Num => ({ units: read(text, scale), scale });
function reducedDue(kernel: string, c: Reduced): Due {
  const [tx, tw] = [ty(c.x), ty(c.w!)];
  const value = (held: Held): string | null => (typeof held === "string" ? held : null);
  const rows = c.rows.map(([x, w]) => [value(x), value(w)] as const).filter(([x, w]) => x !== null && (kernel === "mean" || w !== null)).map(([x, w]) => [parse(x!, tx.scale), w === null ? null : parse(w, tw.scale)] as const);
  if (rows.length === 0) return { null: true };
  if (kernel === "mean") {
    const sum = rows.reduce((n, [x]) => n + x.units, 0n);
    return { value: { units: divide({ units: sum, scale: tx.scale }, { units: BigInt(rows.length), scale: 0 }, tx.scale, "half"), scale: tx.scale } };
  }
  const top = rows.reduce((n, [x, w]) => n + x.units * w!.units, 0n);
  const bottom = rows.reduce((n, [, w]) => n + w!.units, 0n);
  if (bottom === 0n) return { null: true };
  return { value: { units: divide({ units: top, scale: tx.scale + tw.scale }, { units: bottom, scale: tw.scale }, tx.scale, "half"), scale: tx.scale } };
}
if (!only || only.includes("reductions")) {
  for (const c of REDUCED) {
    const [tx, tw] = [ty(c.x), ty(c.w!)];
    const tables = ENGINES.map((engine) => {
      const name = `t${made++}`;
      db.exec(`CREATE TABLE \`e20\`.\`${name}\` (\`g\` UInt8, \`x\` Nullable(${c.x}), \`w\` Nullable(${c.w})) ENGINE = ${engine.sql}`);
      // A NULL is made over a column, so that what a cell says is under it stays stored there (0 where it says nothing).
      const stored = (held: Held, t: Ty): string => ((v) => (t.kind === "int" ? `to${t.text}('${v}')` : `CAST('${v}' AS ${t.text})`))(held === null ? "0" : typeof held === "string" ? held : held.under);
      const isNull = (held: Held): number => (typeof held === "string" ? 0 : 1);
      if (c.rows.length) db.exec(`INSERT INTO \`e20\`.\`${name}\` SELECT g, if(xn = 1, NULL, x) AS x, if(wn = 1, NULL, w) AS w FROM (${c.rows.map(([x, w]) => `SELECT 1 AS g, ${stored(x, tx)} AS x, ${isNull(x)} AS xn, ${stored(w, tw)} AS w, ${isNull(w)} AS wn`).join(" UNION ALL ")})`);
      return name;
    });
    for (const agg of AGGS) {
      const key = `reductions|${agg.kernel}|${agg.id}`;
      const cell: Cell = cells.get(key) ?? (cells.set(key, { section: "reductions", op: agg.kernel, form: agg.id, proposed: agg.proposed, statements: 0, rows: {}, examples: [], wrongBy: {}, types: new Set(), refused: 0 }), cells.get(key)!);
      const sql = agg.sql({ sql: "_chdf_0.`x`", ty: tx, nullable: true }, { sql: "_chdf_0.`w`", ty: tw, nullable: true });
      if (sql === null) continue;
      const due = reducedDue(agg.kernel, c);
      for (const [e, table] of tables.entries()) {
        for (const profile of PROFILES) {
          for (const keyed of [false, true]) {
            cell.statements++;
            const statement = keyed ? `SELECT _chdf_0.\`g\` AS \`g\`, ${sql} AS \`v\` FROM \`e20\`.\`${table}\` AS _chdf_0 GROUP BY _chdf_0.\`g\`` : `SELECT ${sql} AS \`v\` FROM \`e20\`.\`${table}\` AS _chdf_0`;
            let got: string;
            let rows = 1;
            try {
              const answer = db.typed(statement, {}, profile);
              rows = answer.rows.length;
              got = rows === 0 ? "no row" : answer.rows[0]!["v"] === null ? "NULL" : answer.rows[0]!["v"]!;
              cell.types.add(`${c.x}${agg.kernel === "wavg" ? `, ${c.w}` : ""} -> ${answer.types["v"]!.replace(/^Nullable\((.*)\)$/, "$1")}`);
            } catch (error) {
              got = code(error);
            }
            // Grouped, a table with no rows has no group.
            const verdict = keyed && c.rows.length === 0 ? (rows === 0 ? "right" : "WRONG: a group over no rows")
              : "null" in due ? (got === "NULL" ? "right" : `WRONG: ${got} where NULL is due`)
              : "value" in due && /^-?\d+(\.\d+)?$/.test(got) && (() => { try { return read(got, due.value.scale) === due.value.units; } catch { return false; } })() ? "right" : `WRONG: ${got}`;
            cell.rows[verdict.startsWith("WRONG") ? "WRONG" : verdict] = (cell.rows[verdict.startsWith("WRONG") ? "WRONG" : verdict] ?? 0) + 1;
            if (verdict.startsWith("WRONG") && cell.examples.length < 40) cell.examples.push({ types: `${c.x}, ${c.w}`, a: c.id, b: "", due: say(due), got, where: `${label(profile)} / ${ENGINES[e]!.id} / ${keyed ? "grouped" : "no key"}` });
          }
        }
      }
    }
  }
  process.stderr.write(`reductions: done at ${((Date.now() - started) / 1000).toFixed(0)} s\n`);
}
db.exec("DROP DATABASE `e20`");

const out = {
  engine: embedded ? `embedded ${version}` : `ClickHouse ${version}`,
  date: new Date().toISOString().slice(0, 10),
  profiles: PROFILES.map(label),
  paths: Object.fromEntries(mixed.map(([a, b]) => [`${a.text} / ${b.text}`, String(quotientPath(a, b, quotientScale(a, b), "half"))])),
  cells: [...cells.values()].map((c) => ({ ...c, types: [...c.types].sort() })),
};
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
if (!only) writeFileSync(new URL(`results/${embedded ? "embedded" : version}.json`, import.meta.url), JSON.stringify(out) + "\n");
const wrong = (c: (typeof out.cells)[number]): number => Object.entries(c.rows).reduce((n, [what, count]) => n + (what.startsWith("WRONG") ? count : 0), 0);
console.log(`${out.engine}: ${out.cells.reduce((n, c) => n + c.statements, 0)} statements over ${out.profiles.length} profiles, in ${((Date.now() - started) / 1000).toFixed(0)} s`);
for (const c of out.cells) {
  console.log(`${c.proposed ? "PROPOSED " : "         "}${c.section} ${c.op} | ${c.form}: ${wrong(c)} wrong of ${Object.values(c.rows).reduce((n, x) => n + x, 0)} rows; ${Object.entries(c.rows).map(([what, n]) => `${what}: ${n}`).join("; ").slice(0, 400)}`);
  if (wrong(c)) console.log(`            wrong by types: ${Object.entries(c.wrongBy).map(([t, n]) => `${t}: ${n}`).join("; ").slice(0, 1500)}`);
  if (c.proposed) for (const x of c.examples.slice(0, 6)) console.log(`            ${x.types}: ${x.a} and ${x.b}: due ${x.due}, got ${x.got} (${x.where})`);
}
