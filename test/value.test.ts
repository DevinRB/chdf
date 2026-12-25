// Canonical values: one text per value, for every type that takes a literal
// (spec §3.1 rules 3 and 4), and one form per duration (rule 4).

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { ChdfError } from "../src/index.ts";
import { t, type RType, type TypeSpecImpl } from "../src/types.ts";
import { canonical, duration, fixedDuration } from "../src/value.ts";
import { corpus } from "./corpus.ts";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "no error";
};

const text = (value: unknown, type: TypeSpecImpl): string => canonical(value, type.rt) as string;

/** Canonical text read back into a value a user could have written, by the plainest reader there is for each kind. */
function back(canon: string, rt: RType): unknown {
  switch (rt.kind) {
    case "int": return BigInt(canon);
    case "float": return Number(canon);
    case "bool": return canon === "true";
    case "date": return new Date(Number(canon) * 86_400_000).toISOString().slice(0, 10);
    case "time": {
      const scale = 10n ** BigInt(rt.precision ?? 0);
      const ticks = BigInt(canon);
      const seconds = ticks / scale - (ticks % scale < 0n ? 1n : 0n);
      const fraction = (ticks - seconds * scale).toString().padStart(rt.precision ?? 0, "0");
      return `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}${rt.precision ? `.${fraction}` : ""}Z`;
    }
    default: return canon;
  }
}

// One row per type: the spellings of one value, and the one text they all become.
const spellings: readonly (readonly [type: TypeSpecImpl, canon: string, ...values: unknown[]])[] = [
  [t.Int8, "-128", -128, -128n],
  [t.UInt8, "0", 0, -0, 0n],
  [t.Int64, "-9223372036854775808", -9223372036854775808n],
  [t.UInt64, "18446744073709551615", 18446744073709551615n],
  [t.Int128, "170141183460469231731687303715884105727", 2n ** 127n - 1n],
  [t.UInt256, "115792089237316195423570985008687907853269984665640564039457584007913129639935", 2n ** 256n - 1n],
  [t.Float64, "0.1", 0.1, 0.10000000000000000001, 1e-1],
  [t.Float64, "1e+21", 1e21, 1000000000000000000000],
  [t.Float64, "5e-324", 5e-324, Number.MIN_VALUE],
  [t.Float64, "0", 0],
  [t.Float64, "-0", -0],
  [t.Float64, "NaN", NaN, -NaN],
  [t.Float64, "Infinity", Infinity, 1e999],
  [t.Float64, "-Infinity", -Infinity],
  [t.Float32, "0.1", 0.1, Math.fround(0.1), 0.10000000149011612, 0.1000000001],
  [t.Float32, "16777216", 16777216, 16777217],
  [t.Float32, "3.4028235e+38", 3.4028234663852886e38, 3.4028235e38],
  [t.Float32, "1e-45", 1.401298464324817e-45, 1e-45],
  [t.Float32, "-0", -0, -1e-60],
  [t.Float32, "NaN", NaN],
  [t.Decimal(18, 4), "1.5000", "1.5", "1.50", "01.5", "001.500000", "1.5000"],
  [t.Decimal(18, 4), "-1.5000", "-1.5", "-01.50"],
  [t.Decimal(18, 4), "7.0000", 7, 7n, "7", "7.0", "007"],
  [t.Decimal(18, 4), "0.0000", 0, 0n, "0", "-0", "-0.00", "0.0000", "000"],
  [t.Decimal(18, 4), "0.0001", "0.0001", "0.00010"],
  [t.Decimal(18, 4), "99999999999999.9999", "99999999999999.9999"],
  [t.Decimal(9, 0), "-42", -42, -42n, "-42", "-042", "-42.0"],
  [t.Decimal(76, 38), "-12345678901234567890123456789012345678.12345678901234567890123456789012345678", "-12345678901234567890123456789012345678.12345678901234567890123456789012345678"],
  [t.Bool, "true", true],
  [t.Bool, "false", false],
  [t.Enum("BUY", "SELL"), "SELL", "SELL"],
  [t.String, "", ""],
  [t.String, "naïve ☃ 𝄞\t\n\\N'`\0", "naïve ☃ 𝄞\t\n\\N'`\0"],
  [t.FixedString(4), "ab\0\0", "ab", "ab\0", "ab\0\0"],
  [t.FixedString(2), "é", "é"],
  [t.Date, "0", "1970-01-01"],
  [t.Date, "20731", "2026-10-05"],
  [t.Date, "65535", "2149-06-06"],
  [t.Date32, "-25567", "1900-01-01"],
  [t.Date32, "120529", "2299-12-31"],
  [t.DateTime("UTC"), "1791210600", "2026-10-05T14:30:00Z", "2026-10-05 14:30:00Z", "2026-10-05T16:30:00+02:00", "2026-10-05T14:30Z", "2026-10-05T14:30:00.000Z", new Date("2026-10-05T14:30:00Z")],
  [t.DateTime(), "4294967295", "2106-02-07T06:28:15Z"],
  [t.DateTime64(3, "UTC"), "1791210600250", "2026-10-05T14:30:00.250Z", "2026-10-05T14:30:00.25Z", "2026-10-05T09:30:00.2500-0500", new Date(1791210600250)],
  [t.DateTime64(3, "UTC"), "-1500", "1969-12-31T23:59:58.500Z", new Date(-1500)],
  [t.DateTime64(3, "UTC"), "-500", "1969-12-31T23:59:59.500Z"],
  [t.DateTime64(9, "UTC"), "1791210600123456789", "2026-10-05T14:30:00.123456789Z"],
  [t.DateTime64(0), "-2208988800", "1900-01-01T00:00:00Z"],
  [t.UUID, "61f0c404-5cb3-11e7-907b-a6006ad3dba0", "61f0c404-5cb3-11e7-907b-a6006ad3dba0", "61F0C404-5CB3-11E7-907B-A6006AD3DBA0", "61f0C404-5cb3-11E7-907b-A6006ad3dba0"],
  [t.IPv4, "192.168.0.1", "192.168.0.1"],
  [t.IPv4, "0.0.0.0", "0.0.0.0"],
  [t.IPv6, "2001:db8::1", "2001:db8::1", "2001:DB8::1", "2001:0db8:0000:0000:0000:0000:0000:0001", "2001:db8:0:0:0:0:0:1", "2001:db8:0:0::1", "2001:db8::0.0.0.1"],
  [t.IPv6, "::", "::", "0:0:0:0:0:0:0:0", "0::0"],
  [t.IPv6, "::1", "::1", "0:0:0:0:0:0:0:1"],
  [t.IPv6, "1::", "1::", "1:0:0:0:0:0:0:0"],
  [t.IPv6, "1:0:0:2::3", "1:0:0:2:0:0:0:3", "1:0:0:2::3"],
  [t.IPv6, "1::2:0:0:3:4", "1:0:0:2:0:0:3:4", "1::2:0:0:3:4", "1:0:0:2::3:4"],
  [t.IPv6, "1:0:2:3:4:5:6:7", "1:0:2:3:4:5:6:7", "1::2:3:4:5:6:7"],
  [t.IPv6, "::ffff:1.2.3.4", "::ffff:1.2.3.4", "::FFFF:102:304", "0:0:0:0:0:ffff:0102:0304"],
  [t.IPv6, "64:ff9b::102:304", "64:ff9b::1.2.3.4", "64:ff9b::102:304"],
];

test("§3.1 rules 3 and 4: equivalent literal representations normalize to one canonical string per type", () => {
  for (const [type, canon, ...values] of spellings) {
    for (const value of values) {
      assert.equal(text(value, type), canon, `${inspect(value)} as ${type.text}`);
    }
  }
  // Every kind of type that takes a literal is in the table.
  assert.deepEqual([...new Set(spellings.map(([type]) => type.rt.kind))].sort(), ["bool", "date", "decimal", "enum", "float", "int", "ip", "string", "time", "uuid"]);
});

test("§3.1 rule 3: canonical literal strings round-trip identically without precision loss", () => {
  for (const [type, canon] of spellings) {
    const value = back(canon, type.rt);
    assert.equal(text(value, type), canon, `${canon} as ${type.text} read back as ${String(value)}`);
    // Where the text is itself something a user may write, it is already canonical.
    if (typeof value === "string" && type.rt.kind !== "time" && type.rt.kind !== "date") assert.equal(text(canon, type), canon);
  }
  // An exact value never passes through a double (L5): the neighbours of 2^53 and of a 38-digit decimal stay apart.
  assert.equal(text(2n ** 53n + 1n, t.UInt64), "9007199254740993");
  assert.notEqual(text("0.12345678901234567890123456789012345678", t.Decimal(76, 38)), text("0.12345678901234567890123456789012345679", t.Decimal(76, 38)));
});

test("§3.1 rule 3, S15, S23: out-of-range or mismatched literals fail with E-TYPE instead of coercing", () => {
  const refused: readonly (readonly [TypeSpecImpl, unknown])[] = [
    [t.Int8, 128], [t.Int8, "1"], [t.UInt8, -1], [t.UInt64, 2 ** 53], [t.UInt64, 1.5], [t.Int64, NaN],
    [t.Float64, "1.5"], [t.Float64, 1n], [t.Float32, 3.5e38], [t.Float32, -1e39],
    [t.Decimal(18, 4), 1.5], [t.Decimal(18, 4), "1.00001"], [t.Decimal(18, 4), "1e3"], [t.Decimal(18, 4), ".5"], [t.Decimal(18, 4), "+1"], [t.Decimal(18, 4), "1."],
    [t.Decimal(18, 4), "100000000000000"], [t.Decimal(4, 2), "123.45"], [t.Decimal(4, 2), 100], [t.Decimal(4, 4), "1"],
    [t.Bool, 1], [t.Bool, "true"],
    [t.String, 1], [t.String, "\ud800"], [t.String, "x\udfff"], [t.FixedString(2), "abc"], [t.FixedString(2), "éé"],
    [t.Date, "1969-12-31"], [t.Date, "2149-06-07"], [t.Date, "0050-01-01"], [t.Date, "2026-02-30"], [t.Date, "2026-10-05T00:00:00Z"],
    [t.Date32, 20731], [t.Date32, "1899-12-31"], [t.Date32, "2300-01-01"], [t.Date32, "1800-01-01"], [t.Date32, "9999-12-31"], [t.Date32, "0050-01-01"], [t.Date32, "0001-01-01"], [t.Date32, "0000-01-01"], [t.Date32, "0100-02-29"],
    [t.DateTime("UTC"), "2026-10-05T14:30:00"], [t.DateTime("UTC"), "1969-12-31T23:59:59Z"], [t.DateTime("UTC"), "2106-02-07T06:28:16Z"], [t.DateTime("UTC"), "2026-10-05T14:30:00.5Z"],
    [t.DateTime("UTC"), 1791210600], [t.DateTime64(3, "UTC"), new Date(NaN)], [t.DateTime64(3, "UTC"), "2026-10-05T14:30:00.0001Z"], [t.DateTime64(9, "UTC"), "2300-01-01T00:00:00Z"],
    [t.UUID, "61f0c4045cb311e7907ba6006ad3dba0"], [t.UUID, "61f0c404-5cb3-11e7-907b-a6006ad3dbag"], [t.UUID, "{61f0c404-5cb3-11e7-907b-a6006ad3dba0}"],
    [t.IPv4, "256.0.0.1"], [t.IPv4, "001.2.3.4"], [t.IPv4, "1.2.3"], [t.IPv4, "1.2.3.4 "], [t.IPv4, "::1"],
    [t.IPv6, "1.2.3.4"], [t.IPv6, "1::2::3"], [t.IPv6, ":::"], [t.IPv6, "12345::"], [t.IPv6, "1:2:3:4:5:6:7"], [t.IPv6, "1:2:3:4:5:6:7:8:9"], [t.IPv6, "1:2:3:4:5:6:7:8::"],
    [t.IPv6, "::ffff:1.2.3.256"], [t.IPv6, "::g"], [t.IPv6, "::1%eth0"], [t.IPv6, ""],
    [t.Array(t.UInt8), 1], [t.Array(t.UInt8), [256]], [t.Array(t.Array(t.UInt8)), [[256]]], [t.Map(t.String, t.UInt8), { a: 256 }], [t.Tuple(t.UInt8, t.String), [1]], [t.JSON, {}], [t.opaque("JSON"), "{}"],
  ];
  for (const [type, value] of refused) {
    assert.equal(code(() => text(value, type)), "E-TYPE", `${inspect(value)} as ${type.text}`);
  }
  assert.equal(code(() => text("HOLD", t.Enum("BUY", "SELL"))), "E-VALUE");
});

test("S15, S23 [fixture]: issue #144 dates in years 1-99 report range errors (not calendar errors) and Date32 enforces [1900-01-01, 2299-12-31]", () => {
  const errOf = (value: unknown, type: TypeSpecImpl): ChdfError => {
    try {
      text(value, type);
    } catch (err) {
      assert.ok(err instanceof ChdfError);
      return err;
    }
    assert.fail(`Expected E-TYPE for ${inspect(value)} as ${type.text}`);
  };
  // Years 1..99 are valid calendar dates and must report the type's range error, not "is not a calendar date."
  assert.match(errOf("0050-01-01", t.Date32).message, /"0050-01-01" is outside the range of Date32\./);
  assert.match(errOf("0001-01-01", t.Date32).message, /"0001-01-01" is outside the range of Date32\./);
  assert.match(errOf("0004-02-29", t.Date32).message, /"0004-02-29" is outside the range of Date32\./);
  const d50 = errOf("0050-01-01", t.Date);
  assert.match(d50.message, /"0050-01-01" is outside the range of Date\./);
  assert.notEqual(d50.suggestion, "Use Date32 for dates outside 1970-01-01 to 2149-06-06.", "Date out-of-range outside Date32 bounds must not suggest Date32");
  assert.equal(errOf("1969-12-31", t.Date).suggestion, "Use Date32 for dates outside 1970-01-01 to 2149-06-06.");
  // Non-leap century / invalid day in years 1..999 still report "is not a calendar date."
  assert.match(errOf("0100-02-29", t.Date32).message, /"0100-02-29" is not a calendar date\./);
  assert.match(errOf("0050-02-30", t.Date32).message, /"0050-02-30" is not a calendar date\./);
  // Date32 range boundaries: 1899-12-31 and 2300-01-01 fail with Date32 range message.
  assert.match(errOf("1899-12-31", t.Date32).message, /"1899-12-31" is outside the range of Date32\./);
  assert.match(errOf("2300-01-01", t.Date32).message, /"2300-01-01" is outside the range of Date32\./);
});

test("§3.1 rule 4: equivalent duration spellings normalize to one canonical form", () => {
  const same = (form: unknown, ...inputs: unknown[]) => {
    for (const input of inputs) {
      assert.deepEqual(duration(input), form, inspect(input));
      assert.equal(JSON.stringify(duration(input)), JSON.stringify(form), "canonical JSON serialization must match for identical hashing");
    }
  };
  // The three spellings the spec names.
  same({ kind: "fixed", ns: "300000000000" }, "5m", [5, "minute"], "300s");
  same({ kind: "fixed", ns: "300000000000" }, [300, "second"], "300000ms", "5.0m", "05m", [300_000, "millisecond"], "300000000us", "300000000000ns");
  same({ kind: "fixed", ns: "1" }, "1ns", [1, "nanosecond"], "0.001us", "0.000001ms", "0.000000001s");
  same({ kind: "fixed", ns: "5400000000000" }, "1.5h", "90m", [1.5, "hour"], [90, "minute"], "5400s");
  same({ kind: "fixed", ns: "100000000" }, "0.1s", [0.1, "second"], "100ms", [100, "millisecond"]);
  same({ kind: "fixed", ns: "604800000000000" }, "1w", "7d", "168h", [1, "week"], [7, "day"]);
  // Past 2^53 nanoseconds (104 days) the text stays exact (rule 3).
  same({ kind: "fixed", ns: "31536000000000000" }, "365d", [365, "day"], "8760h");
  same({ kind: "calendar", months: 12 }, "1y", "12mo", "4q", [1, "year"], [12, "month"], [4, "quarter"]);
  same({ kind: "calendar", months: 6 }, "6mo", "2q", "0.5y", [0.5, "year"]);
  // A day is 86 400 seconds and a month is a month: neither spells the other.
  assert.notDeepEqual(duration("30d"), duration("1mo"));
  assert.ok(Object.isFrozen(duration("5m")));
});

test("§3.1 rule 4: invalid or non-exact durations fail with E-TYPE without rounding", () => {
  const refused: readonly unknown[] = [
    "5", "m", "", "5 m", " 5m", "5m ", "5M", "5min", "-5m", "+5m", "1e3s", ".5s", "5.s", "0x10s", "Infinitys", "NaNs", "5m5s", "5m; DROP TABLE market.canary",
    "0s", "0.0h", [0, "second"], "0.5ns", "0.0000000001s", [0.0001, "microsecond"], "0.1mo", "0.1y", [0.5, "month"],
    [5, "fortnight"], [5, "m"], [5, "constructor"], [5, "__proto__"], ["5", "minute"], [5n, "minute"], [NaN, "second"], [Infinity, "second"], [-1, "hour"], [1e21, "second"], [1e-7, "second"],
    [5], [5, "minute", "x"], [], 5, 5n, null, undefined, {}, { kind: "fixed", ns: "1" }, `${"9".repeat(20)}y`,
    ...corpus,
  ];
  for (const input of refused) assert.equal(code(() => duration(input)), "E-TYPE", inspect(input));
  // Where a fixed length is needed, a calendar length is not one.
  assert.deepEqual(fixedDuration("5m"), duration("5m"));
  for (const input of ["1mo", "1q", "1y", [1, "month"]]) assert.equal(code(() => fixedDuration(input)), "E-TYPE", JSON.stringify(input));
});

test("S15, S23 [fixture]: composite/opaque literal errors describe the true cause and precision-excess timestamps include actionable suggestions (#623)", () => {
  const errOf = (value: unknown, rt: RType, what?: string): ChdfError => {
    try {
      canonical(value, rt, what);
    } catch (err) {
      assert.ok(err instanceof ChdfError);
      return err;
    }
    assert.fail(`Expected ChdfError for ${inspect(value)} as ${rt.text || rt.kind}`);
  };

  // Item 2: Constant Map, Tuple, and nested Array literals are now supported (decision 0221, #630);
  // unsupported JSON/opaque composites and malformed composite shapes must still report clear E-TYPE errors without blaming missing frame schema (`tableRef(...)`).
  assert.deepEqual(canonical({ a: 1 }, t.Map(t.String, t.Int64).rt, "lit()"), [["a", "1"]]);
  assert.deepEqual(canonical([1, "a"], t.Tuple(t.Int64, t.String).rt, "lit()"), ["1", "a"]);
  assert.deepEqual(canonical([[1]], t.Array(t.Array(t.UInt8)).rt, "lit()"), [["1"]]);

  const mapJsonErr = errOf({ a: {} }, t.Map(t.String, t.JSON).rt, "lit()");
  assert.equal(mapJsonErr.code, "E-TYPE");
  assert.doesNotMatch(mapJsonErr.message, /tableRef/);

  const tupleArityErr = errOf([1], t.Tuple(t.Int64, t.String).rt, "lit()");
  assert.equal(tupleArityErr.code, "E-TYPE");
  assert.doesNotMatch(tupleArityErr.message, /tableRef/);

  const jsonErr = errOf({ a: 1 }, t.JSON.rt, "lit()");
  assert.equal(jsonErr.code, "E-TYPE");
  assert.match(jsonErr.message, /composite type JSON/);
  assert.doesNotMatch(jsonErr.message, /tableRef/);
  assert.match(jsonErr.suggestion, /cast\(t\.JSON\)|sql`/);

  const nestedJsonErr = errOf([{}], t.Array(t.JSON).rt, "lit()");
  assert.equal(nestedJsonErr.code, "E-TYPE");
  assert.doesNotMatch(nestedJsonErr.message, /tableRef/);

  const opaqueErr = errOf("x", t.opaque("Point").rt, "lit()");
  assert.equal(opaqueErr.code, "E-TYPE");
  assert.match(opaqueErr.message, /opaque type Point/);
  assert.doesNotMatch(opaqueErr.message, /tableRef/);

  // Truly untyped (`any`) column still suggests giving the frame a schema with tableRef(...).
  const anyErr = errOf(1, { kind: "any", nullable: true, text: "" });
  assert.equal(anyErr.code, "E-TYPE");
  assert.match(anyErr.message, /has type unknown/);
  assert.match(anyErr.suggestion, /tableRef\(database, table, columns\)/);

  // Item 6: Date, InstantValue, and ISO string with excess precision against DateTime / DateTime64 give actionable suggestions.
  const dt0Date = errOf(new Date("2025-06-15T12:30:45.123Z"), t.DateTime("UTC").rt);
  assert.equal(dt0Date.code, "E-TYPE");
  assert.match(dt0Date.message, /2025-06-15T12:30:45\.123Z has more precision than DateTime\('UTC'\)\./);
  assert.match(dt0Date.suggestion, /now\(\)/);
  assert.match(dt0Date.suggestion, /2025-06-15T12:30:45Z/);
  assert.match(dt0Date.suggestion, /truncate milliseconds/);

  const dt1Date = errOf(new Date("2025-06-15T12:30:45.123Z"), t.DateTime64(1, "UTC").rt);
  assert.equal(dt1Date.code, "E-TYPE");
  assert.match(dt1Date.suggestion, /now\(\)/);
  assert.match(dt1Date.suggestion, /DateTime64\(3\)/);

  const dt0Iso = errOf("2025-06-15T12:30:45.5Z", t.DateTime("UTC").rt);
  assert.equal(dt0Iso.code, "E-TYPE");
  assert.match(dt0Iso.suggestion, /2025-06-15T12:30:45Z/);
  assert.match(dt0Iso.suggestion, /DateTime64\(1\)/);

  const dt3Iso = errOf("2025-06-15T12:30:45.123456Z", t.DateTime64(3, "UTC").rt);
  assert.equal(dt3Iso.code, "E-TYPE");
  assert.match(dt3Iso.suggestion, /at most 3 fractional second digits/);
  assert.match(dt3Iso.suggestion, /DateTime64\(6\)/);
});

