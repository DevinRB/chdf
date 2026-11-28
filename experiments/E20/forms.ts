// E20: the SQL each numeric operator is proposed to compile to, as text over two operands, and an oracle for what each is due.
//
// Nothing here talks to an engine. `run.ts` asks every form over every input and compares; `timing.ts` times the quotient.
// The forms are written from the operand's type alone, as the printer has it at plan compile: a decimal's digits and scale, an
// integer's width and sign. The oracle is exact: every value is an integer of units at a scale, as a `bigint`.

/** A numeric type as the forms see it. */
export interface Ty {
  readonly text: string;
  readonly kind: "decimal" | "int";
  /** A decimal's digits after the point. An integer has none. */
  readonly scale: number;
  /** The bits of the largest magnitude the type's storage holds: 31, 63, 127 or 255 for a decimal, and an integer's width, less one when it is signed. */
  readonly mag: number;
  readonly signed: boolean;
  /** The storage in bits. */
  readonly width: number;
}

export function ty(text: string): Ty {
  let m: RegExpExecArray | null;
  if ((m = /^Decimal\((\d+), (\d+)\)$/.exec(text))) {
    const digits = Number(m[1]);
    const width = digits <= 9 ? 32 : digits <= 18 ? 64 : digits <= 38 ? 128 : 256;
    return { text, kind: "decimal", scale: Number(m[2]), mag: width - 1, signed: true, width };
  }
  if ((m = /^(U?)Int(\d+)$/.exec(text))) {
    const width = Number(m[2]);
    return { text, kind: "int", scale: 0, mag: m[1] ? width : width - 1, signed: !m[1], width };
  }
  throw new Error(`not a type of E20: ${text}`);
}

/** An operand: its SQL, its type, and whether it can be NULL. */
export interface Arg { readonly sql: string; readonly ty: Ty; readonly nullable?: boolean }

/** Whether any of `tests` holds, as the function `or`: the printer keeps the operator's text for a plan's own `or`. */
const anyOf = (tests: readonly string[]): string => (tests.length === 1 ? tests[0]! : `or(${tests.join(", ")})`);
/**
 * A constant whose type matters, a scale or a 0 or 1 that stands in for an integer: unsigned, whatever else the statement holds.
 * On 26.8 under the old analyzer a literal in an aggregate's argument or a grouping key is bound to the constant of the same text
 * that the WHERE left behind, and a parameter of a signed type leaves a signed one (collide.ts).
 */
const u8 = (n: number): string => `toUInt8(${n})`;
/** 0 or 1 as a decimal of a type: a constant of the operand's own type, so that standing in for one changes no type. */
const constant = (value: 0 | 1, t: Ty): string => `toDecimal${t.width}(${value}, ${u8(t.scale)})`;
/**
 * `wide`, a decimal of 256 bits and `places` places that can be NULL, brought to `out` bits at `scale`: 0 where it is NULL, with
 * the NULL put back over it. A conversion fails where the value is past its bits, and under a NULL the server computes a value
 * all the same, from whatever is stored under the NULL and the other operand as it stands: a table keeps what `nullIf` and `if`
 * left there (under.ts). That value is nobody's, and it must not fail the query.
 */
const broughtBack = (wide: string, places: number, out: 128 | 256, scale: number): string => `arrayMap(x -> if(isNull(x), NULL, toDecimal${out}(ifNull(x, toDecimal256(0, ${u8(places)})), ${u8(scale)})), [${wide}])[1]`;

/**
 * 0: at most 64 bits of magnitude, a decimal of up to 18 digits or an integer of up to 64 bits. Two of them added, subtracted or
 * multiplied fit 128 bits whatever they hold. 1: at most 128 bits, where two fit 256. 2: more, with nothing above.
 */
export const level = (t: Ty): 0 | 1 | 2 => (t.mag <= 64 ? 0 : t.mag <= 128 ? 1 : 2);

/** The operand as a decimal of `width` bits at its own scale. A conversion at one scale multiplies nothing. */
function dec(x: Arg, width: 128 | 256): string {
  if (x.ty.kind === "decimal" && x.ty.width === width) return x.sql;
  return `toDecimal${width}(${x.sql}, ${u8(x.ty.scale)})`;
}

/** The digits and the scale of what `+`, `-` and `*` give, or null where the scale is past the digits. */
export function arithType(op: "+" | "-" | "*", a: Ty, b: Ty): { digits: 38 | 76; scale: number } | null {
  const digits = Math.max(level(a), level(b)) === 2 ? 76 : 38;
  const scale = op === "*" ? a.scale + b.scale : Math.max(a.scale, b.scale);
  return scale > digits ? null : { digits, scale };
}

/** `+`, `-` and `*` with a decimal on either side (S13). */
export function arith(op: "+" | "-" | "*", a: Arg, b: Arg): string | null {
  const type = arithType(op, a.ty, b.ty);
  if (!type) return null;
  const top = Math.max(level(a.ty), level(b.ty));
  if (top === 0) return `(${dec(a, 128)} ${op} ${dec(b, 128)})`;
  const wide = `(${dec(a, 256)} ${op} ${dec(b, 256)})`;
  // Brought back to 128 bits, which fails past them: a NULL beside the largest UInt128 is NULL, and not that failure.
  if (top === 1) return a.nullable || b.nullable ? broughtBack(wide, type.scale, 128, type.scale) : `toDecimal128(${wide}, ${u8(type.scale)})`;
  // With an operand of more than 128 bits there is nothing above: the result can wrap, or fail on a server that checks. Where an
  // operand is NULL neither happens: both stand as 0 there, and the result is the NULL.
  if (!a.nullable && !b.nullable) return wide;
  const none = anyOf([a.nullable ? "isNull(x)" : "", b.nullable ? "isNull(y)" : ""].filter((test) => test));
  const still = (name: string, x: Arg): string => dec({ sql: `if(${none}, ${x.ty.kind === "decimal" ? constant(0, x.ty) : u8(0)}, ${name})`, ty: x.ty }, 256);
  return `arrayMap((x, y) -> if(${none}, NULL, (${still("x", a)} ${op} ${still("y", b)})), [${a.sql}], [${b.sql}])[1]`;
}

/** The scale of a quotient: the dividend's, or the divisor's where the dividend is an integer. */
export const quotientScale = (a: Ty, b: Ty): number => (a.kind === "decimal" ? a.scale : b.scale);

export type Rounding = "half" | "truncate";

/**
 * The scale the dividend is given before the server divides. The server's quotient has the scale of its dividend, truncated, and it
 * refuses a dividend of fewer places than the divisor (error 69). So the dividend gets the places of the result and one more, the
 * guard digit, or the divisor's places where those are more: rounding half away from zero reads the first place past the scale, and
 * places past that one change nothing.
 */
export const dividendScale = (b: Ty, scale: number, rounding: Rounding): number => Math.max(rounding === "half" ? scale + 1 : scale, b.scale);

/** Which way a quotient is computed: in 128 bits, in 256, or by `divideDecimal`, which carries any size and fails past 76 digits. */
export function quotientPath(a: Ty, b: Ty, scale: number, rounding: Rounding): 128 | 256 | "divideDecimal" {
  // The dividend's units times 10^k is what the server divides, and the largest it has to hold. A bit to spare, for the rounding.
  const need = a.mag + Math.ceil((dividendScale(b, scale, rounding) - a.scale + b.scale) * Math.log2(10));
  return need <= 126 && b.mag <= 127 ? 128 : need <= 254 && b.mag <= 255 ? 256 : "divideDecimal";
}

/**
 * `/` with a decimal on either side and no float (S13): rounded half away from zero, or truncated, at `scale`; NULL on a zero divisor.
 * `out` is the width of the result: 128 bits, or 256 where an operand has more than 128.
 */
export function quotient(a: Arg, b: Arg, scale: number, rounding: Rounding, out: 128 | 256 = Math.max(level(a.ty), level(b.ty)) === 2 ? 256 : 128): string {
  const rounded = (q: string): string => (rounding === "half" ? `round(${q}, ${scale})` : q);
  const path = quotientPath(a.ty, b.ty, scale, rounding);
  if (path !== "divideDecimal") {
    const places = dividendScale(b.ty, scale, rounding);
    const q = rounded(`(toDecimal${path}(${a.sql}, ${u8(places)}) / nullIf(${dec(b, path)}, 0))`);
    // In the width it was computed in, the quotient at one place fewer always fits. Brought from 256 bits to 128 it can fail, and
    // under a NULL dividend it must not: the server divides what is stored under the NULL.
    return path > out && a.nullable ? broughtBack(q, places, out, scale) : `toDecimal${out}(${q}, ${u8(scale)})`;
  }
  // `divideDecimal` fails on a zero divisor, and on a NULL one too, which is a zero underneath (26.8 and the embedded engine). So
  // where there is no quotient, a NULL on either side or a zero divisor, the dividend is 0 and the divisor 1: the server may
  // compute the branch it does not take (`short_circuit_function_evaluation`), over whatever is stored under a NULL, and a
  // dividend over 1 with a guard digit can pass 76 digits where the row is NULL anyway. They stand so before either is made a
  // decimal: an integer is one by a conversion, which fails for a UInt256 past 2^255 on the newer servers. It is asked for one
  // place more than the scale whichever the rounding, and a conversion truncates that place away: on 26.8 it gives 0 for a
  // dividend of one digit that it has no zero to append to, 0.01 over 1 at two places.
  const none = anyOf([a.nullable ? "isNull(x)" : "", b.nullable ? "isNull(z)" : "", "z = 0"].filter((test) => test));
  const own = (x: Arg, name: string, value: 0 | 1): string => (x.ty.kind === "decimal" ? `if(${none}, ${constant(value, x.ty)}, ${name})` : `toDecimal${x.ty.mag <= 127 ? 128 : 256}(if(${none}, ${u8(value)}, ${name}), ${u8(0)})`);
  return `arrayMap((x, z) -> if(${none}, NULL, toDecimal${out}(${rounded(`divideDecimal(${own(a, "x", 0)}, ${own(b, "z", 1)}, ${u8(scale + 1)})`)}, ${u8(scale)})), [${a.sql}], [${b.sql}])[1]`;
}

/** The floor of the quotient of two integers of one type, and what it leaves (S14): NULL on a zero divisor and for the least value by -1. */
export function whole(op: "floordiv" | "mod", a: Arg, b: Arg): string {
  const t = a.ty.text;
  if (!a.ty.signed) return op === "floordiv" ? `intDivOrNull(${a.sql}, ${b.sql})` : `to${t}(moduloOrNull(${a.sql}, ${b.sql}))`;
  // The server's quotient rounds toward zero. It is one too many where the remainder is not zero and has not the divisor's sign.
  const down = "(sign(moduloOrZero(x, y)) * sign(y) < 0)";
  const body = op === "floordiv" ? `intDivOrNull(x, y) - ${down}` : `moduloOrNull(x, y) + y * ${down}`;
  return `arrayMap((x, y) -> to${t}(${body}), [${a.sql}], [${b.sql}])[1]`;
}

/**
 * A decimal compared with an integer, by the decimal's whole parts (S27, issue #160). `d` is the decimal, whichever side it stood
 * on. The floor and the ceiling are taken in 76 digits: in its own width the floor of a decimal's least value wraps.
 */
export function decimalInt(op: "=" | "!=" | "<" | "<=" | ">" | ">=", d: Arg, i: Arg): string {
  const wide = (x: string): string => (d.ty.width === 256 ? x : `toDecimal256(${x}, ${u8(d.ty.scale)})`);
  const low = (x: string): string => `toInt256(floor(${wide(x)}))`;
  const high = (x: string): string => `toInt256(ceil(${wide(x)}))`;
  switch (op) {
    case "<": return `(${low(d.sql)} < ${i.sql})`;
    case ">=": return `(${low(d.sql)} >= ${i.sql})`;
    case "<=": return `(${high(d.sql)} <= ${i.sql})`;
    case ">": return `(${high(d.sql)} > ${i.sql})`;
    case "=": return `arrayMap((x, y) -> ((${low("x")} = y) AND (${high("x")} = y)), [${d.sql}], [${i.sql}])[1]`;
    case "!=": return `arrayMap((x, y) -> ((${low("x")} != y) OR (${high("x")} != y)), [${d.sql}], [${i.sql}])[1]`;
  }
}

/** Two decimals compared: in 76 digits where their scales differ and both have at most 38, and otherwise as they stand. */
export function decimalDecimal(op: string, a: Arg, b: Arg): string {
  const through = a.ty.scale !== b.ty.scale && level(a.ty) < 2 && level(b.ty) < 2;
  return through ? `(${dec(a, 256)} ${op} ${dec(b, 256)})` : `(${a.sql} ${op} ${b.sql})`;
}

// ---- the mean and the weighted average of a decimal -----------------------------------------------------------------------

/**
 * The exact sum of a decimal column for a quotient: an input of up to 18 digits as the server sums it, in 38 digits, which no table
 * can fill; one of 19 to 38 digits in 76, and not brought back, since the quotient is; a wider one as the server sums it (S13).
 * Over no value a sum is NULL, so it is an operand that can be.
 */
function total(x: Arg): Arg {
  const wide = x.ty.width > 64;
  return { sql: `sum(${wide && x.ty.width <= 128 ? `toDecimal256(${x.sql}, ${u8(x.ty.scale)})` : x.sql})`, ty: ty(`Decimal(${wide ? 76 : 38}, ${x.ty.scale})`), nullable: true };
}
/** The width of a reduction's result: 128 bits unless an input has more. */
const outOf = (...inputs: readonly Ty[]): 128 | 256 => (inputs.some((t) => level(t) === 2) ? 256 : 128);

/** `mean` of a decimal (S13): its exact sum over the count of its values, as a quotient at its scale. */
export function meanOf(x: Arg): string {
  return quotient(total(x), { sql: `count(${x.sql})`, ty: ty("UInt64") }, x.ty.scale, "half", outOf(x.ty));
}

/**
 * `wavg` of a decimal by a decimal or an integer (S13): the exact sum of the exact products over the exact sum of the weights where
 * both are present, as a quotient with the value's places. The weight of a row where either side is NULL is 0: that adds nothing to
 * the sum, as a NULL would be skipped, and no conversion is computed over what is stored under a NULL.
 */
export function wavgOf(x: Arg, w: Arg): string | null {
  const product = arith("*", x, w);
  const type = arithType("*", x.ty, w.ty);
  if (!product || !type) return null;
  const none = [x, w].filter((part) => part.nullable).map((part) => `isNull(${part.sql})`);
  const there = none.length ? `if(${anyOf(none)}, ${w.ty.kind === "decimal" ? constant(0, w.ty) : u8(0)}, ${w.sql})` : w.sql;
  const weight: Arg = w.ty.kind === "decimal" ? { sql: there, ty: w.ty } : { sql: `toDecimal${w.ty.mag <= 127 ? 128 : 256}(${there}, ${u8(0)})`, ty: ty(w.ty.mag <= 64 ? "Decimal(18, 0)" : w.ty.mag <= 127 ? "Decimal(38, 0)" : "Decimal(76, 0)") };
  return quotient(total({ sql: product, ty: ty(`Decimal(${type.digits}, ${type.scale})`) }), total(weight), x.ty.scale, "half", outOf(x.ty, w.ty));
}

// ---- the oracle -----------------------------------------------------------------------------------------------------------

/** An exact number: `units` of 10^-scale. */
export interface Num { readonly units: bigint; readonly scale: number }

const ten = (n: number): bigint => 10n ** BigInt(n);
export const fits = (units: bigint, bits: number): boolean => units >= -(1n << BigInt(bits - 1)) && units < 1n << BigInt(bits - 1);

/**
 * What a form is due: a value, NULL, a failed query, or, where 256 bits have nothing above them, anything at all. `orFails` is a
 * value the query may fail instead of giving, and never give another: a quotient of more than 38 digits, which `divideDecimal`
 * refuses where the quotient with its guard digit passes 76 digits.
 */
export type Due = { readonly value: Num; readonly orFails?: true } | { readonly null: true } | { readonly fails: true } | { readonly any: true };

/** A value past what a decimal of 76 digits is for: more than 76 digits, in a decimal's 256 bits or in an integer's. */
export const pastDigits = (n: Num, t: Ty): boolean => t.width === 256 && (n.units >= ten(76) || n.units <= -ten(76));

export function arithDue(op: "+" | "-" | "*", a: Num, ta: Ty, b: Num, tb: Ty): Due | null {
  const type = arithType(op, ta, tb);
  if (!type) return null;
  const units = op === "*" ? a.units * b.units : a.units * ten(type.scale - a.scale) + (op === "+" ? 1n : -1n) * b.units * ten(type.scale - b.scale);
  if (type.digits === 38) return fits(units, 128) ? { value: { units, scale: type.scale } } : { fails: true };
  // A UInt256 of 2^255 or more has no decimal: 26.8 wraps it and the newer engines fail (README).
  if ([[a, ta] as const, [b, tb] as const].some(([n, t]) => t.kind === "int" && !t.signed && t.width === 256 && n.units >= 1n << 255n)) return { any: true };
  return fits(units, 256) ? { value: { units, scale: type.scale } } : { any: true };
}

/** a / b at `scale`: rounded half away from zero, or truncated. */
export function divide(a: Num, b: Num, scale: number, rounding: Rounding): bigint {
  const [n, d] = [a.units * ten(scale + b.scale), b.units * ten(a.scale)];
  const [an, ad] = [n < 0n ? -n : n, d < 0n ? -d : d];
  const q = rounding === "half" ? (2n * an + ad) / (2n * ad) : an / ad;
  return (n < 0n) !== (d < 0n) ? -q : q;
}

export function quotientDue(a: Num, ta: Ty, b: Num, tb: Ty, scale: number, rounding: Rounding): Due {
  // With an operand of more than 128 bits the quotient is `divideDecimal`'s, and that function is wrong at the top of 76 digits: for
  // a divisor of 76 digits, whose multiples it carries in 256 bits, and for the least value 256 bits hold (README). An operand past
  // 76 digits has no decimal to begin with.
  const top = Math.max(level(ta), level(tb)) === 2;
  if (top && (pastDigits(a, ta) || pastDigits(b, tb) || b.units >= ten(75) || b.units <= -ten(75))) return { any: true };
  if (b.units === 0n) return { null: true };
  const units = divide(a, b, scale, rounding);
  if (!top) return fits(units, 128) ? { value: { units, scale } } : { fails: true };
  return fits(units, 256) ? { value: { units, scale }, orFails: true } : { fails: true };
}

export function wholeDue(op: "floordiv" | "mod", a: bigint, b: bigint, t: Ty): Due {
  const least = t.signed ? -(1n << BigInt(t.width - 1)) : 0n;
  if (b === 0n || (t.signed && a === least && b === -1n)) return { null: true };
  let q = a / b;
  if (a % b !== 0n && (a < 0n) !== (b < 0n)) q -= 1n;
  return { value: { units: op === "floordiv" ? q : a - b * q, scale: 0 } };
}

export function compare(a: Num, b: Num): -1 | 0 | 1 {
  const d = a.units * ten(b.scale) - b.units * ten(a.scale);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

/** The text of an exact number, as an engine prints a decimal: no zeros after its last digit. */
export function show(n: Num): string {
  const neg = n.units < 0n;
  const digits = (neg ? -n.units : n.units).toString().padStart(n.scale + 1, "0");
  const whole = digits.slice(0, digits.length - n.scale);
  const fraction = digits.slice(digits.length - n.scale).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** What an engine printed, as units at `scale`. */
export function read(text: string, scale: number): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error(`not a number: ${text}`);
  const fraction = (m[3] ?? "").padEnd(scale, "0");
  if (fraction.length > scale) throw new Error(`${text} has more than ${scale} places`);
  return (m[1] ? -1n : 1n) * BigInt(m[2]! + fraction);
}
