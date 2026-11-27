// E12, the part that asks no hosted service: checks on the embedded engine alone.
//
//   node --no-warnings experiments/E12/local.ts [instants] [slots] [division] [guard] [beside]
//
// Added after an independent audit of the experiment (issue #133) found claims the kept results did
// not carry, and lowerings proposed on issues #110, #114, #120 and #125 that had been tried on a few
// points only. Each section widens one of them on the engine every commit is tested on, and keeps what it
// saw in results/local.json. Nothing here leaves the machine, so it costs no quota and can be
// run again at any time.
//
//   instants   the number form and the text form of an instant parameter, over many points and settings
//   slots      a parameter typed in UTC beside columns of another zone and of none: rows and granules
//   division   the floored quotient and remainder made from the server's truncating pair, on every
//              pair of Int8 and of UInt8, and at the ends of every integer type
//   guard      the guard on presence flags alone, in its position, as a direct query and through a
//              parameterized view; and the rule on twelve trees of and, or and not
//   beside     the smaller facts: a decimal beside a float at several scales, a lambda of two
//              variables, a length added to a date, and a dictionary as system.tables shows it

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
// @ts-expect-error a module of plain JavaScript, shared with run.mjs
import { keyUse } from "./hosted.mjs";

type Row = Readonly<Record<string, string | null>>;
type Answer = { readonly rows: readonly Row[] } | { readonly code: number; readonly error: string };

const db = new Engine({ profile: {}, reset: false });
const stamp = (): string => new Date().toISOString().replace(/\.\d+Z$/, "Z");

function ask(sql: string, params: Record<string, unknown> = {}): Answer {
  try {
    return { rows: db.query(sql, params) };
  } catch (error) {
    const why = String((error as Error)?.message ?? error).split("\n")[0]!.replace(/\s*\(version [^)]*\)\s*$/, "").replace(/^.*?(Code: \d+)/, "$1");
    return { code: Number(/Code: (\d+)/.exec(why)?.[1] ?? 0), error: why.replace(/^Code: \d+\. DB::Exception: /, "").slice(0, 200) };
  }
}
/** The one cell of a one-row answer, or `error <code>`. */
const cell = (answer: Answer): string | null => ("rows" in answer ? Object.values(answer.rows[0] ?? { none: "no row" })[0] ?? null : `error ${answer.code}`);
const granules = (sql: string, params: Record<string, unknown> = {}): string => {
  const answer = ask(`EXPLAIN indexes = 1 ${sql}`, params);
  if (!("rows" in answer)) return `error ${answer.code}`;
  const use = keyUse(answer.rows.map((row) => Object.values(row)[0]).join("\n"));
  return use.granules ?? use.condition;
};

// ---- instants ------------------------------------------------------------------------------------------------

const pad = (n: number | bigint, width = 2): string => String(n).padStart(width, "0");
/** `YYYY-MM-DD hh:mm:ss.fff` in UTC of milliseconds since the epoch, by the proleptic Gregorian calendar. */
function text(ms: bigint): string {
  const day = 86_400_000n;
  let days = ms / day;
  let rest = ms % day;
  if (rest < 0n) { rest += day; days -= 1n; }
  // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm), in integers.
  const z = days + 719_468n;
  const era = (z >= 0n ? z : z - 146_096n) / 146_097n;
  const doe = z - era * 146_097n;
  const yoe = (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const d = doy - (153n * mp + 2n) / 5n + 1n;
  const m = mp < 10n ? mp + 3n : mp - 9n;
  const y = yoe + era * 400n + (m <= 2n ? 1n : 0n);
  const s = rest / 1000n;
  return `${pad(y, 4)}-${pad(m)}-${pad(d)} ${pad(s / 3600n)}:${pad((s / 60n) % 60n)}:${pad(s % 60n)}.${pad(rest % 1000n, 3)}`;
}
const utc = (iso: string): bigint => BigInt(Date.parse(iso));

/** A generator with a seed, so that a run can be made again: mulberry32. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function instants(): unknown {
  const read64 = (sent: string, settings = ""): string | null =>
    cell(ask(`SELECT toString(toUnixTimestamp64Milli({p:DateTime64(3, 'UTC')})) AS ms${settings}`, { p: sent }));
  const read32 = (sent: string, settings = ""): string | null => cell(ask(`SELECT toString(toUnixTimestamp({p:DateTime('UTC')})) AS s${settings}`, { p: sent }));

  // The number form. Whole seconds from 0 to 10 010, each with a fraction of .000 and of .500, for DateTime64(3);
  // whole seconds for DateTime. What is refused, and what is read as another instant.
  const number64 = { tried: 0, refused: [] as number[], wrong: [] as string[] };
  for (let s = 0; s <= 10_010; s++) {
    for (const fraction of ["000", "500"]) {
      number64.tried++;
      const got = read64(`${s}.${fraction}`);
      if (got?.startsWith("error")) { if (fraction === "000") number64.refused.push(s); else if (!number64.refused.includes(s)) number64.wrong.push(`${s}.${fraction}: refused where ${s}.000 is read`); }
      else if (got !== String(s * 1000 + Number(fraction))) number64.wrong.push(`${s}.${fraction} read as ${got} ms`);
    }
  }
  const number32 = { tried: 0, refused: [] as number[], wrong: [] as string[] };
  for (let s = 0; s <= 10_010; s++) {
    number32.tried++;
    const got = read32(String(s));
    if (got?.startsWith("error")) number32.refused.push(s);
    else if (got !== String(s)) number32.wrong.push(`${s} read as ${got} s`);
  }
  const span = (list: readonly number[]): string => (list.length ? `${list[0]} to ${list.at(-1)}${list.length === list.at(-1)! - list[0]! + 1 ? ", every one" : `, ${list.length} of them`}` : "none");
  const before = Object.fromEntries(["-0.001", "-0.500", "-0.999", "-1.000", "-1.500", "-999.000", "-1000.000", "-9999.000", "-10000.000", "-86400.000"].map((sent) => [sent, read64(sent)]));

  // The text form, at the edges of what each type and the calendar can say.
  const edges = ["0001-01-01T00:00:00.000Z", "1000-01-01T00:00:00.000Z", "1677-09-21T00:12:43.145Z", "1899-12-31T23:59:59.999Z", "1900-01-01T00:00:00.000Z", "1969-12-31T23:59:59.999Z",
    "1970-01-01T00:00:00.000Z", "1970-01-01T00:16:40.000Z", "1970-01-01T02:46:39.999Z", "2038-01-19T03:14:08.000Z", "2106-02-07T06:28:15.000Z", "2262-04-11T23:47:16.854Z",
    "2299-12-31T23:59:59.999Z", "2300-01-01T00:00:00.000Z", "3000-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"];
  const atEdges = edges.map((iso) => {
    const ms = utc(iso);
    const seconds = ms / 1000n - (ms % 1000n < 0n ? 1n : 0n);
    const asNumber = `${ms < 0n && ms > -1000n ? "-0" : ms / 1000n}.${pad((ms < 0n ? -ms : ms) % 1000n, 3)}`;
    return { instant: iso, ms: String(ms), "text, DateTime64(3)": read64(text(ms)), "number, DateTime64(3)": read64(asNumber), "text, DateTime": ms % 1000n === 0n ? read32(text(ms).slice(0, 19)) : null, seconds: String(seconds) };
  });

  // The text form on drawn instants, between 1900 and 2299, the range the server documents for DateTime64.
  const random = seeded(12);
  const low = utc("1900-01-01T00:00:00.000Z");
  const width = Number(utc("2299-12-31T23:59:59.999Z") - low);
  const drawn = Array.from({ length: 5000 }, () => low + BigInt(Math.floor(random() * width)));
  const firstHours = Array.from({ length: 2000 }, (_, i) => BigInt(i * 5003 + (i % 7) * 131));  // inside the first 10 000 s, where the number form fails
  const sample = [...drawn, ...firstHours];
  const misread: string[] = [];
  for (let at = 0; at < sample.length; at += 250) {
    const batch = sample.slice(at, at + 250);
    const answer = ask(`SELECT toString([${batch.map((_, i) => `toUnixTimestamp64Milli({p${i}:DateTime64(3, 'UTC')})`).join(", ")}]) AS ms`, Object.fromEntries(batch.map((ms, i) => [`p${i}`, text(ms)])));
    const got = "rows" in answer ? (JSON.parse(answer.rows[0]!["ms"]!.replace(/'/g, '"')) as (string | number)[]).map(String) : batch.map(() => `error ${(answer as { code: number }).code}`);
    batch.forEach((ms, i) => { if (got[i] !== String(ms)) misread.push(`${text(ms)} read as ${got[i]}`); });
  }

  // The text form under a session that would move a text with no zone of its own, and under each way to read a date.
  const zones = ["UTC", "Asia/Tokyo", "America/New_York", "Asia/Kolkata"];
  const formats = ["basic", "best_effort", "best_effort_us"];
  const moved: string[] = [];
  let cells = 0;
  for (const zone of zones) {
    for (const format of formats) {
      const settings = ` SETTINGS session_timezone = '${zone}', date_time_input_format = '${format}'`;
      for (const ms of [0n, 999_000n, 9_999_000n, utc("2026-03-04T05:06:07.890Z"), utc("2026-11-01T05:30:00.000Z"), utc("1969-12-31T23:59:59.500Z")]) {
        cells++;
        const got = read64(text(ms), settings);
        if (got !== String(ms)) moved.push(`${text(ms)} under ${zone}, ${format}: ${got}`);
        if (ms >= 0n && ms % 1000n === 0n) {
          cells++;
          const got32 = read32(text(ms).slice(0, 19), settings);
          if (got32 !== String(ms / 1000n)) moved.push(`${text(ms).slice(0, 19)} as DateTime under ${zone}, ${format}: ${got32}`);
        }
      }
    }
  }
  // The control: the same text in a slot that names no zone is read in the session's.
  const noZone = Object.fromEntries(zones.map((zone) => [zone, cell(ask(`SELECT toString(toUnixTimestamp({p:DateTime})) AS s SETTINGS session_timezone = '${zone}'`, { p: "2026-03-04 05:06:07" }))]));

  return {
    "number form, DateTime64(3, 'UTC')": { tried: number64.tried, "whole seconds refused": span(number64.refused), "read as another instant": number64.wrong.length ? number64.wrong.slice(0, 8) : "none" },
    "number form, DateTime('UTC')": { tried: number32.tried, "whole seconds refused": span(number32.refused), "read as another instant": number32.wrong.length ? number32.wrong.slice(0, 8) : "none" },
    "number form before the epoch, DateTime64(3, 'UTC')": before,
    "at the edges": atEdges,
    "text form, drawn": { tried: sample.length, "drawn": "5 000 between 1900-01-01 and 2299-12-31, with seed 12, and 2 000 inside the first 10 000 seconds", misread: misread.length ? misread.slice(0, 8) : "none", misreadCount: misread.length },
    "text form under session settings": { cells, zones, formats, moved: moved.length ? moved : "none" },
    "the same text in a slot with no zone, by session zone": noZone,
  };
}

// ---- slots ---------------------------------------------------------------------------------------------------

function slots(): unknown {
  db.exec("DROP DATABASE IF EXISTS e12");
  db.exec("CREATE DATABASE e12");
  const start = 1_767_225_600;  // 2026-01-01 00:00:00 UTC
  const columns = "plain DateTime, tokyo DateTime('Asia/Tokyo'), fine DateTime64(3), finer DateTime64(6, 'America/New_York'), v UInt32";
  const fill = (table: string): void =>
    db.exec(`INSERT INTO e12.${table} SELECT toDateTime(${start} + number * 60), toDateTime(${start} + number * 60, 'Asia/Tokyo'), toDateTime64(${start} + number * 60, 3), toDateTime64(${start} + number * 60, 6, 'America/New_York'), number FROM numbers(6400)`);
  const keys = ["plain", "tokyo", "fine", "finer"] as const;
  for (const key of keys) {
    db.exec(`CREATE TABLE e12.by_${key} (${columns}) ENGINE = MergeTree ORDER BY ${key} SETTINGS index_granularity = 64`);
    fill(`by_${key}`);
  }
  const at = start + 3200 * 60;  // the middle row
  const stampText = text(BigInt(at) * 1000n);
  const session = " SETTINGS session_timezone = 'America/New_York'";
  const out: Record<string, unknown> = { rows: 6400, "granules of each table": 100, "the instant": `${stampText} UTC, the 3 201st of 6 400 rows`, session: "America/New_York" };
  for (const key of keys) {
    const fineSlot = key === "fine" ? "DateTime64(3, 'UTC')" : key === "finer" ? "DateTime64(6, 'UTC')" : "DateTime('UTC')";
    const sent = key === "fine" ? stampText : key === "finer" ? `${stampText}000` : stampText.slice(0, 19);
    const own = key === "plain" ? "DateTime" : key === "tokyo" ? "DateTime('Asia/Tokyo')" : key === "fine" ? "DateTime64(3)" : "DateTime64(6, 'America/New_York')";
    const number = key === "fine" || key === "finer" ? `${at}.000` : String(at);
    const count = (where: string, params: Record<string, unknown>): string | null => cell(ask(`SELECT toString(count()) AS n FROM e12.by_${key} WHERE ${where}${session}`, params));
    out[key] = {
      type: own,
      "rows from the instant on, by arithmetic": count(`toUnixTimestamp(${key}) >= ${at}`, {}),
      "text in a slot typed in UTC: rows": count(`${key} >= {p:${fineSlot}}`, { p: sent }),
      "text in a slot typed in UTC: granules": granules(`SELECT sum(v) FROM e12.by_${key} WHERE ${key} >= {p:${fineSlot}}${session}`, { p: sent }),
      "a number in a slot of the column's own type, as today: rows": count(`${key} >= {p:${own}}`, { p: number }),
      "a number in a slot of the column's own type, as today: granules": granules(`SELECT sum(v) FROM e12.by_${key} WHERE ${key} >= {p:${own}}${session}`, { p: number }),
      "text in a slot of the column's own type: rows": count(`${key} >= {p:${own}}`, { p: sent }),
    };
  }
  return out;
}

// ---- division ------------------------------------------------------------------------------------------------

/** The floored pair of two integers, exactly. */
function floored(a: bigint, b: bigint): { q: bigint; m: bigint } {
  let q = a / b;
  let m = a % b;
  if (m !== 0n && m < 0n !== b < 0n) { q -= 1n; m += b; }
  return { q, m };
}

function division(): unknown {
  /** The candidate: the server's truncating pair, moved by one where the remainder and the divisor differ in sign. The outputs of the statements below take names of their own: the server substitutes an output alias for a same-named column. */
  const candidate = (type: string, a = "a", b = "b"): { m: string; q: string } => {
    const r = `moduloOrNull(${a}, ${b})`;
    const fix = `((${r} != 0) AND ((${r} < 0) != (${b} < 0)))`;
    return { m: `to${type}(if(${fix}, ${r} + ${b}, ${r}))`, q: `to${type}(intDivOrNull(${a}, ${b}) - ${fix})` };
  };
  /** The form first proposed on issue #114, kept to show where it fails. */
  const withdrawn = (type: string, a = "a", b = "b"): string => `to${type}(moduloOrNull(moduloOrNull(${a}, ${b}) + ${b}, ${b}))`;
  const fits = (value: bigint, bits: number, signed: boolean): boolean => (signed ? value >= -(1n << BigInt(bits - 1)) && value < 1n << BigInt(bits - 1) : value >= 0n && value < 1n << BigInt(bits));

  const judge = (rows: readonly Row[], bits: number, signed: boolean) => {
    const wrong = { m: [] as string[], q: [] as string[], old: [] as string[] };
    let nulls = 0;
    const notes = new Set<string>();
    for (const row of rows) {
      const a = BigInt(row["av"]!);
      const b = BigInt(row["bv"]!);
      // NULL is expected on a zero divisor, and where the quotient is a number the type cannot hold: the remainder
      // is what the quotient leaves, so it has no value there either. That is one pair of a signed type.
      let want = b === 0n ? null : floored(a, b);
      if (want === null) nulls++;
      else if (!fits(want.q, bits, signed)) {
        notes.add(`floordiv(${a}, ${b}) is ${want.q}, which the type does not hold: NULL is expected of both`);
        want = null;
      }
      const check = (name: "m" | "q" | "old", got: string | null, expected: bigint | null): void => {
        if ((got === null ? null : BigInt(got)) !== expected) wrong[name].push(`${a}, ${b}: ${got ?? "NULL"}, not ${expected ?? "NULL"}`);
      };
      check("m", row["m"] ?? null, want && want.m);
      check("q", row["q"] ?? null, want && want.q);
      if ("old" in row) check("old", row["old"] ?? null, want && want.m);
    }
    return { pairs: rows.length, "with a zero divisor, NULL expected": nulls, "mod wrong": wrong.m.length ? wrong.m.slice(0, 6) : "none", "mod wrong, count": wrong.m.length, "floordiv wrong": wrong.q.length ? wrong.q.slice(0, 6) : "none",
      "floordiv wrong, count": wrong.q.length, "the form first proposed, wrong": "old" in (rows[0] ?? {}) ? (wrong.old.length ? wrong.old.slice(0, 6) : "none") : "not run", "the form first proposed, wrong, count": wrong.old.length, notes: [...notes] };
  };
  const rowsOf = (answer: Answer): readonly Row[] => {
    if (!("rows" in answer)) throw new Error(`division: ${answer.code} ${answer.error}`);
    return answer.rows;
  };

  const out: Record<string, unknown> = {};
  // Every pair of an 8-bit type.
  for (const [type, from] of [["Int8", "number - 128"], ["UInt8", "number"]] as const) {
    const signed = type === "Int8";
    const { m, q } = signed ? candidate(type) : { m: "moduloOrNull(a, b)", q: "intDivOrNull(a, b)" };
    const sql = `SELECT toString(a) AS av, toString(b) AS bv, toString(${m}) AS m, toString(${q}) AS q${signed ? `, toString(${withdrawn(type)}) AS old` : ""}, toTypeName(${m}) AS mt, toTypeName(${q}) AS qt, toTypeName(moduloOrNull(a, b)) AS server_mod, toTypeName(intDivOrNull(a, b)) AS server_div ` +
      `FROM (SELECT to${type}(${from}) AS a FROM numbers(256)) AS x CROSS JOIN (SELECT to${type}(${from}) AS b FROM numbers(256)) AS y`;
    const rows = rowsOf(ask(sql));
    out[`${type}, every pair`] = { form: signed ? { mod: m, floordiv: q } : { mod: m, floordiv: q }, types: { mod: rows[0]?.["mt"], floordiv: rows[0]?.["qt"], "the server's moduloOrNull": rows[0]?.["server_mod"], "the server's intDivOrNull": rows[0]?.["server_div"] }, ...judge(rows, 8, signed) };
  }
  // The ends of every integer type, where a sum can leave the type, with a few values from its middle.
  for (const bits of [8, 16, 32, 64, 128, 256]) {
    for (const signed of [true, false]) {
      const type = `${signed ? "Int" : "UInt"}${bits}`;
      const top = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
      const quarter = 1n << BigInt(bits - 2);
      const values = (signed ? [-top - 1n, -top, -quarter - 1n, -quarter, -7n, -1n, 0n, 1n, 7n, quarter, quarter + 1n, top - 1n, top] : [0n, 1n, 7n, quarter, quarter + 1n, top / 2n, top / 2n + 1n, top - 1n, top]).map(String);
      const { m, q } = signed ? candidate(type) : { m: "moduloOrNull(a, b)", q: "intDivOrNull(a, b)" };
      const list = `[${values.map((v) => `to${type}('${v}')`).join(", ")}]`;
      const sql = `SELECT toString(a) AS av, toString(b) AS bv, toString(${m}) AS m, toString(${q}) AS q${signed ? `, toString(${withdrawn(type)}) AS old` : ""}, toTypeName(${m}) AS mt, toTypeName(${q}) AS qt ` +
        `FROM (SELECT arrayJoin(${list}) AS a) AS x CROSS JOIN (SELECT arrayJoin(${list}) AS b) AS y`;
      const answer = ask(sql);
      out[`${type}, at its ends`] = "rows" in answer ? { values: values.length, types: { mod: answer.rows[0]?.["mt"], floordiv: answer.rows[0]?.["qt"] }, ...judge(answer.rows, bits, signed) } : { refused: `error ${answer.code}: ${answer.error}` };
    }
  }
  // A float: the server's pair truncates there as well, and gives an integer for the quotient.
  out["a float, -7.5 by 2"] = ask(
    "SELECT toString(intDivOrNull(a, b)) AS server_intDivOrNull, toTypeName(intDivOrNull(a, b)) AS its_type, toString(a % b) AS server_remainder, toString(floor(a / b)) AS floor_of_the_quotient, toTypeName(floor(a / b)) AS floor_type, " +
    "toString(a - b * floor(a / b)) AS what_the_floor_leaves FROM (SELECT materialize(-7.5) AS a, materialize(2.) AS b)");
  out["a decimal, -7.50 by 2.00"] = ask("SELECT toString(intDivOrNull(a, b)) AS server_intDivOrNull, toString(a % b) AS server_remainder FROM (SELECT materialize(toDecimal64('-7.50', 2)) AS a, materialize(toDecimal64('2.00', 2)) AS b)");
  // What the server's own pair says of the two cases a type cannot hold.
  out["the server, where the quotient leaves the type"] = Object.fromEntries(
    [["intDivOrNull(toInt8(-128), toInt8(-1))", ""], ["moduloOrNull(toInt8(-128), toInt8(-1))", ""], ["intDivOrNull(toInt64('-9223372036854775808'), toInt64(-1))", ""], ["moduloOrNull(toInt64('-9223372036854775808'), toInt64(-1))", ""]]
      .map(([sql]) => [sql, cell(ask(`SELECT toString(${sql}) AS v`))]));
  return out;
}

// ---- guard ---------------------------------------------------------------------------------------------------

function guard(): unknown {
  db.exec("DROP DATABASE IF EXISTS e12g");
  db.exec("CREATE DATABASE e12g");
  db.exec("CREATE TABLE e12g.k (sym String, venue LowCardinality(String), v UInt32) ENGINE = MergeTree ORDER BY (sym, venue) SETTINGS index_granularity = 128");
  // 64 symbols, each one granule of 128 rows, over four venues.
  db.exec("INSERT INTO e12g.k SELECT concat('S', leftPad(toString(intDiv(number, 128)), 2, '0')) AS sym, concat('V', toString(intDiv(number % 128, 32))) AS venue, number AS v FROM numbers(8192) ORDER BY sym, venue");
  const flag = (name: string): string => `{set_${name}:UInt8}`;
  const A = "(sym = {a:String})";
  const B = "(sym = {b:String})";
  const C = "(venue = {b:String})";
  // An `or` whose every operand may go, where it stands beside an `and`: true when both have gone.
  const guardedOr = `((${flag("a")} = 0 AND ${flag("b")} = 0) OR ((${flag("a")} = 1 AND ${A}) OR (${flag("b")} = 1 AND ${B})))`;
  // An `and` whose every operand may go, where it stands beside an `or`: false when both have gone. Its fixed neighbour is one symbol.
  const guardedAnd = `((sym = 'S60') OR ((${flag("a")} = 1 OR ${flag("b")} = 1) AND ((${flag("a")} = 0 OR ${A}) AND (${flag("b")} = 0 OR ${C}))))`;
  db.exec(`CREATE VIEW e12g.guarded_or AS SELECT v, sym, venue FROM e12g.k WHERE ${guardedOr}`);
  db.exec(`CREATE VIEW e12g.guarded_and AS SELECT v, sym, venue FROM e12g.k WHERE ${guardedAnd}`);
  const cases = [
    { flags: [1, 1], or: "(sym = 'S07') OR (sym = 'S40')", and: "(sym = 'S60') OR ((sym = 'S07') AND (venue = 'V2'))" },
    { flags: [1, 0], or: "(sym = 'S07')", and: "(sym = 'S60') OR (sym = 'S07')" },
    { flags: [0, 1], or: "(sym = 'S40')", and: "(sym = 'S60') OR (venue = 'V2')" },
    { flags: [0, 0], or: "1", and: "(sym = 'S60')" },
  ];
  const out: unknown[] = [];
  for (const one of cases) {
    const [fa, fb] = one.flags as [number, number];
    for (const shape of ["or", "and"] as const) {
      const b = shape === "or" ? "S40" : "V2";
      const params = { set_a: String(fa), set_b: String(fb), a: fa ? "S07" : "", b: fb ? b : "" };
      const where = shape === "or" ? guardedOr : guardedAnd;
      const special = one[shape];
      const view = `e12g.guarded_${shape}(set_a = ${fa}, set_b = ${fb}, a = '${fa ? "S07" : ""}', b = '${fb ? b : ""}')`;
      const sum = (from: string, params2: Record<string, unknown> = {}): string | null => cell(ask(`SELECT concat(toString(count()), ' rows, sum ', toString(sum(v))) AS s FROM ${from}`, params2));
      out.push({
        shape: shape === "or" ? "an or of two optional criteria, beside an and" : "an and of two optional criteria, beside an or",
        flags: `(${fa}, ${fb})`,
        "must equal": special === "1" ? "no criterion" : special,
        specialised: { answer: sum(`e12g.k WHERE ${special}`), granules: granules(`SELECT sum(v) FROM e12g.k WHERE ${special}`) },
        "direct query": { answer: sum(`e12g.k WHERE ${where}`, params), granules: granules(`SELECT sum(v) FROM e12g.k WHERE ${where}`, params) },
        "parameterized view": { answer: sum(view), granules: granules(`SELECT sum(v) FROM ${view}`) },
      });
    }
  }
  // The rule in general, on trees of `and`, `or` and `not`: every set of parameters, against the predicate S26 leaves.
  type Tree = { readonly c: string; readonly flags: readonly string[] } | { readonly op: "and" | "or"; readonly of: readonly Tree[] } | { readonly not: Tree };
  const sets = (name: string): string => `{set_${name}:UInt8}`;
  /** "This has gone", on the flags alone; null for what cannot go. A criterion behind two flags has gone when either is 0. */
  const gone = (t: Tree): string | null => {
    if ("c" in t) return t.flags.length ? `(${t.flags.map((f) => `${sets(f)} = 0`).join(" OR ")})` : null;
    if ("not" in t) return gone(t.not);
    const parts = t.of.map(gone);
    return parts.every((part) => part !== null) ? `(${parts.join(" AND ")})` : null;
  };
  /** "Something of this is left": the negation of `gone`, written out. */
  const left = (t: Tree): string => ("c" in t ? `(${t.flags.map((f) => `${sets(f)} = 1`).join(" AND ")})` : "not" in t ? left(t.not) : `(${t.of.map(left).join(" OR ")})`);
  /** The predicate where it stands: beside an `and` a criterion that has gone reads true, beside an `or` false. */
  const write = (t: Tree, beside: "and" | "or"): string => {
    if ("c" in t) return t.flags.reduceRight((inner, f) => (beside === "and" ? `(${sets(f)} = 0 OR ${inner})` : `(${sets(f)} = 1 AND ${inner})`), t.c);
    if ("not" in t) return `(NOT ${write(t.not, beside === "and" ? "or" : "and")})`;
    const body = `(${t.of.map((x) => write(x, t.op)).join(t.op === "and" ? " AND " : " OR ")})`;
    if (t.op === beside || gone(t) === null) return body;
    return t.op === "or" ? `(${gone(t)} OR ${body})` : `(${left(t)} AND ${body})`;
  };
  /** What S26 leaves once the parameters of `omitted` have gone; null when nothing is left. */
  const kept = (t: Tree, omitted: ReadonlySet<string>): string | null => {
    if ("c" in t) return t.flags.some((f) => omitted.has(f)) ? null : t.c;
    if ("not" in t) { const inner = kept(t.not, omitted); return inner === null ? null : `(NOT ${inner})`; }
    const parts = t.of.map((x) => kept(x, omitted)).filter((part): part is string => part !== null);
    return parts.length ? `(${parts.join(t.op === "and" ? " AND " : " OR ")})` : null;
  };
  const value: Readonly<Record<string, string>> = { a: "S07", b: "S40", c: "V2", d: "S21", e: "V0", f: "S0", g: "7" };
  const crit = (name: string, column: string): Tree => ({ c: `(${column} = {${name}:String})`, flags: [name] });
  const [a, b2, c2, d, e] = [crit("a", "sym"), crit("b", "sym"), crit("c", "venue"), crit("d", "sym"), crit("e", "venue")];
  const two: Tree = { c: "(sym = concat({f:String}, {g:String}))", flags: ["f", "g"] };
  const fixed: Tree = { c: "(sym = 'S60')", flags: [] };
  const trees: readonly (readonly [string, Tree])[] = [
    ["or(a, b)", { op: "or", of: [a, b2] }],
    ["and(a, c)", { op: "and", of: [a, c2] }],
    ["not(or(a, b))", { not: { op: "or", of: [a, b2] } }],
    ["not(and(a, c))", { not: { op: "and", of: [a, c2] } }],
    ["or(or(a, b), d)", { op: "or", of: [{ op: "or", of: [a, b2] }, d] }],
    ["or(a, b, d)", { op: "or", of: [a, b2, d] }],
    ["or(fixed, and(a, c))", { op: "or", of: [fixed, { op: "and", of: [a, c2] }] }],
    ["or(a, fixed)", { op: "or", of: [a, fixed] }],
    ["or(one criterion of f and g, d)", { op: "or", of: [two, d] }],
    ["or(and(a, c), d)", { op: "or", of: [{ op: "and", of: [a, c2] }, d] }],
    ["and(or(a, b), or(d, e))", { op: "and", of: [{ op: "or", of: [a, b2] }, { op: "or", of: [d, e] }] }],
    ["and(or(a, b), not(or(d, e)))", { op: "and", of: [{ op: "or", of: [a, b2] }, { not: { op: "or", of: [d, e] } }] }],
  ];
  const flagsOf = (t: Tree): string[] => [...new Set("c" in t ? t.flags : "not" in t ? flagsOf(t.not) : t.of.flatMap(flagsOf))];
  const general: unknown[] = [];
  trees.forEach(([name, tree], index) => {
    const flags = flagsOf(tree);
    const where = write(tree, "and");
    db.exec(`CREATE VIEW e12g.tree_${index} AS SELECT v, sym, venue FROM e12g.k WHERE ${where}`);
    const off = { rows: [] as string[], granules: [] as string[], "view rows": [] as string[], "view granules": [] as string[] };
    let saidTwoWays = 0;
    for (let mask = 0; mask < 1 << flags.length; mask++) {
      const set = new Set(flags.filter((_, i) => mask & (1 << i)));
      const omitted = new Set(flags.filter((f) => !set.has(f)));
      const params = Object.fromEntries(flags.flatMap((f) => [[`set_${f}`, set.has(f) ? "1" : "0"], [f, set.has(f) ? value[f]! : ""]]));
      const special = kept(tree, omitted) ?? "1";
      const view = `e12g.tree_${index}(${Object.entries(params).map(([key, v]) => `${key} = ${key.startsWith("set_") ? v : `'${v}'`}`).join(", ")})`;
      const answer = (from: string, sent: Record<string, unknown>): string | null => cell(ask(`SELECT concat(toString(count()), ' rows, sum ', toString(sum(v))) AS s FROM ${from}`, sent));
      const sent = Object.fromEntries(Object.entries(params).filter(([key]) => key.startsWith("set_") || set.has(key)));
      const wantRows = answer(`e12g.k WHERE ${special}`, sent);
      const wantGranules = granules(`SELECT sum(v) FROM e12g.k WHERE ${special}`, sent);
      const label = `set {${[...set].join(", ")}}`;
      if (answer(`e12g.k WHERE ${where}`, params) !== wantRows) off.rows.push(label);
      // A criterion that contradicts itself (`sym = 'S07' AND sym = 'S21'`) is folded to a constant false in the specialised
      // query, which then has no index step, and selects 0 of the granules behind flags. Both read nothing.
      const nothing = (text: string): boolean => text.startsWith("0/") || (text.startsWith("no index step") && wantRows?.startsWith("0 rows") === true);
      const same = (text: string): boolean => text === wantGranules || (nothing(text) && nothing(wantGranules));
      const got = granules(`SELECT sum(v) FROM e12g.k WHERE ${where}`, params);
      if (!same(got)) off.granules.push(`${label}: ${got}, not ${wantGranules}`);
      else if (got !== wantGranules) saidTwoWays++;
      if (answer(view, {}) !== wantRows) off["view rows"].push(label);
      const viewGot = granules(`SELECT sum(v) FROM ${view}`);
      if (!same(viewGot)) off["view granules"].push(`${label}: ${viewGot}, not ${wantGranules}`);
    }
    general.push({ tree: name, written: where.replace(/\{set_(\w):UInt8\}/g, "$1").replace(/\{(\w):String\}/g, "{$1}"), "sets of parameters": 1 << flags.length,
      "rows that differ": off.rows.length ? off.rows : "none", "granules that differ": off.granules.length ? off.granules : "none", "through a view, rows that differ": off["view rows"].length ? off["view rows"] : "none", "through a view, granules that differ": off["view granules"].length ? off["view granules"] : "none",
      "sets where nothing is read, and the specialised query has no index step to say so": saidTwoWays });
  });
  return { table: "8 192 rows, 64 symbols of one granule each, ordered by (sym, venue)", cases: out, "the rule on trees": general };
}

// ---- beside --------------------------------------------------------------------------------------------------

function beside(): unknown {
  const one = (sql: string, params: Record<string, unknown> = {}): unknown => {
    const answer = ask(sql, params);
    return "rows" in answer ? (answer.rows.length === 1 ? answer.rows[0] : answer.rows) : `error ${answer.code}: ${answer.error}`;
  };
  // A decimal beside a float, as the server compares them and with the decimal converted first.
  const scales = [1, 2, 9, 10, 18, 19, 30, 37];
  const decimalBesideFloat = scales.map((scale) => ({
    scale,
    ...(one(`SELECT toString(d = f) AS server_eq, toString(d < f) AS server_lt, toString(d > f) AS server_gt, toString(toFloat64(d) = f) AS converted_eq, toString(toFloat64(e) = g) AS converted_eq_0_7, toString(e = g) AS server_eq_0_7 ` +
      `FROM (SELECT materialize(CAST('0.1' AS Decimal(38, ${scale}))) AS d, materialize(0.1) AS f, materialize(CAST('0.7' AS Decimal(38, ${scale}))) AS e, materialize(0.7) AS g)`) as object),
  }));

  db.exec("DROP DATABASE IF EXISTS e12d");
  db.exec("CREATE DATABASE e12d");
  db.exec("CREATE TABLE e12d.venues (id UInt8, name String) ENGINE = Memory");
  db.exec("INSERT INTO e12d.venues VALUES (1, 'NYSE'), (2, 'ARCA')");
  db.exec("CREATE DICTIONARY e12d.venue_names (id UInt8, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(DATABASE 'e12d' TABLE 'venues')) LAYOUT(FLAT()) LIFETIME(0) COMMENT 'Names of venues'");
  db.exec("CREATE TABLE e12d.pairs (base String, quote String, rate Float64) ENGINE = Memory");
  db.exec("CREATE DICTIONARY e12d.rates (base String, quote String, rate Float64) PRIMARY KEY base, quote SOURCE(CLICKHOUSE(DATABASE 'e12d' TABLE 'pairs')) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)");

  return {
    "a decimal beside a float, 0.1 and 0.7 at each scale of a Decimal(38, S)": decimalBesideFloat,
    "a NaN among the values of the other reductions": one(
      "SELECT toString(varSampOrNull(x)) AS var, toString(stddevSampOrNull(x)) AS std, toString(covarSampOrNull(x, y)) AS cov, toString(corr(x, y)) AS corr, toString(sum(x * w) / sum(w)) AS wavg, " +
      "toString(argMin(x, k)) AS first_by_k, toString(argMax(x, k)) AS last_by_k, toString(count(x)) AS count, toString(uniqExact(x)) AS nunique, toString(quantileExactInclusiveOrNull(0.5)(x)) AS median, toString(minOrNull(x)) AS min, toString(maxOrNull(x)) AS max " +
      "FROM values('x Float64, y Float64, w Float64, k UInt8', (nan, 1, 1, 1), (1, 2, 1, 2), (3, 4, 1, 3))"),
    "a lambda of two variables around one of one, named by level": one(
      "SELECT toString(arrayMap((_chdf_v0, _chdf_v1) -> arrayMap(_chdf_v2 -> _chdf_v0 + _chdf_v1 + _chdf_v2, [1, 2]), [10, 20], [100, 200])) AS a"),
    "a length added to a date": one(
      "SELECT toString(toDate('2026-01-31') + INTERVAL 3 DAY) AS plus_3_days, toTypeName(toDate('2026-01-31') + INTERVAL 3 DAY) AS its_type, toString(toDate('2026-01-31') + INTERVAL 1 MONTH) AS plus_1_month, " +
      "toTypeName(toDate('2026-01-31') + INTERVAL 1 MONTH) AS month_type, toString(toDate('2028-02-29') + INTERVAL 1 YEAR) AS leap_day_plus_1_year, toString(toDate('2026-03-31') - INTERVAL 1 MONTH) AS minus_1_month, " +
      "toTypeName(toDate('2026-01-31') + INTERVAL 1 HOUR) AS plus_1_hour_type, toTypeName(toDate32('2026-01-31') + INTERVAL 3 DAY) AS date32_type"),
    "dictionaries, as system.tables shows them": one("SELECT name, engine, comment, create_table_query AS definition FROM system.tables WHERE database = 'e12d' AND engine = 'Dictionary' ORDER BY name"),
    "their columns, as system.columns shows them": one("SELECT table, name, type FROM system.columns WHERE database = 'e12d' AND table IN ('venue_names', 'rates') ORDER BY table, position"),
    "the same, as system.dictionaries shows them": one(
      "SELECT name, toString(`key.names`) AS key_names, toString(`key.types`) AS key_types, toString(`attribute.names`) AS attribute_names, toString(`attribute.types`) AS attribute_types FROM system.dictionaries WHERE database = 'e12d' ORDER BY name"),
  };
}

// ---- main ----------------------------------------------------------------------------------------------------

const SECTIONS = { instants, slots, division, guard, beside } as const;
const asked = process.argv.slice(2).filter((name): name is keyof typeof SECTIONS => name in SECTIONS);
const run = asked.length ? asked : (Object.keys(SECTIONS) as (keyof typeof SECTIONS)[]);
const file = new URL("./results/local.json", import.meta.url);
const out: Record<string, unknown> = { ranAt: stamp(), version: db.version(), engine: "embedded" };
for (const name of run) {
  const started = performance.now();
  out[name] = SECTIONS[name]();
  console.log(`${name}: ${Math.round(performance.now() - started)} ms`);
}
for (const database of ["e12", "e12g", "e12d"]) db.exec(`DROP DATABASE IF EXISTS ${database}`);
if (!asked.length) {
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`wrote ${file.pathname}`);
} else console.log(JSON.stringify(out, null, 1));
