// E19: which SQL gives each reduction of scope `none` what spec §5.3 and S3, S4, S5, S11, S12 say, on every reference server.
//
//   node --no-warnings experiments/E19/run.ts                                            the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/run.ts     a server
//
// Each candidate is written as the printer writes a measure: over the stage's alias `_chdf_0`, a `.where` as the kernel over
// `if(c, x, NULL)` with the condition's value a parameter, `.distinct()` over the S5 key of a float. Each is asked over the
// inputs below, on a Memory and a MergeTree table, with no group key (one row, even over no rows: S4) and grouped by `g`, under
// every profile the server has. What comes back is compared with values worked out by hand from the rules, written below with
// how each was had. The database `e19` is created, and dropped first if it is there. Results go to results/<version>.json.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";

// ---- inputs ------------------------------------------------------------------------------------------------------------

/** A value as written into a VALUES list. */
type Lit = string;
/** NaN with other bits than the server's `nan`: its sign bit set. */
const OTHER_NAN = "reinterpretAsFloat64(bitOr(reinterpretAsUInt64(nan), 9223372036854775808))";
const I64_MAX = "9223372036854775807";
const I64_MIN = "-9223372036854775808";
const U64_MAX = "18446744073709551615";

/** What a kernel gives, by the rule: NULL, a number (compared to 12 places), an exact value as text (compared exactly, for a value
 * the result type holds exactly), or NaN and the infinities. */
type Want = null | number | `=${string}` | "nan" | "inf" | "-inf";

interface Case {
  readonly id: string;
  /** Column types of x, and of y where the kernel takes two. */
  readonly x: string;
  readonly y?: string;
  readonly rows: readonly (readonly [Lit] | readonly [Lit, Lit])[];
  /** Kept rows under `.where` are `rows`; these are added with the condition false, and would change every answer. */
  readonly junk: readonly (readonly [Lit] | readonly [Lit, Lit])[];
  readonly want: Readonly<Record<string, Want>>;
}

const SQRT = Math.sqrt;
// One argument. sumMin2 is sum({ minCount: 2 }); var1 and std1 are ddof 1, var0 and std0 ddof 0, with "fewer than ddof + 1
// values is NULL" (the recommendation; the reading "fewer than two, whatever ddof" differs only where one value is given).
const F = "Nullable(Float64)";
const empty = { count: "=0", sum: "=0", sumOrNull: null, sumMin2: null, mean: null, min: null, max: null, nunique: "=0", median: null, var1: null, var0: null, std1: null, std0: null } as const;
const ONE: readonly Case[] = [
  { id: "no rows", x: F, rows: [], junk: [["1000"], ["nan"]], want: empty },
  { id: "only NULL", x: F, rows: [["NULL"], ["NULL"]], junk: [["1000"], ["nan"]], want: empty },
  // [3]: the mean, min, max and median are 3; the deviation is 0, so the population variance is 0, and the sample one has no divisor.
  { id: "one value", x: F, rows: [["3"]], junk: [["1000"], ["nan"]], want: { count: "=1", sum: 3, sumOrNull: 3, sumMin2: null, mean: 3, min: 3, max: 3, nunique: "=1", median: 3, var1: null, var0: 0, std1: null, std0: 0 } },
  // One NaN, and one infinity: a single value under ddof 0 is (x - x)², which is NaN for both (S3; IEEE). With one value the
  // sample variance has no divisor, so NULL.
  { id: "one NaN", x: F, rows: [["nan"]], junk: [["1000"]], want: { count: "=1", sum: "nan", sumOrNull: "nan", sumMin2: null, mean: "nan", min: "nan", max: "nan", nunique: "=1", median: "nan", var1: null, var0: "nan", std1: null, std0: "nan" } },
  { id: "one infinity", x: F, rows: [["-inf"]], junk: [["1000"], ["nan"]], want: { count: "=1", sum: "-inf", sumOrNull: "-inf", sumMin2: null, mean: "-inf", min: "-inf", max: "-inf", nunique: "=1", median: "-inf", var1: null, var0: "nan", std1: null, std0: "nan" } },
  { id: "two equal values", x: F, rows: [["2"], ["2"]], junk: [["1000"], ["nan"]], want: { count: "=2", sum: 4, sumOrNull: 4, sumMin2: 4, mean: 2, min: 2, max: 2, nunique: "=1", median: 2, var1: 0, var0: 0, std1: 0, std0: 0 } },
  // [1, 2, 3, 4] and a NULL: mean 2.5, squared deviations 2.25 + 0.25 + 0.25 + 2.25 = 5, so 5/3 and 5/4; R-7 median 2.5.
  { id: "ordinary values and a NULL", x: F, rows: [["1"], ["NULL"], ["2"], ["3"], ["4"]], junk: [["1000"], ["nan"]], want: { count: "=4", sum: 10, sumOrNull: 10, sumMin2: 10, mean: 2.5, min: 1, max: 4, nunique: "=4", median: 2.5, var1: 5 / 3, var0: 1.25, std1: SQRT(5 / 3), std0: SQRT(1.25) } },
  { id: "ordinary values, not Nullable", x: "Float64", rows: [["1"], ["2"], ["3"], ["4"]], junk: [["1000"], ["nan"]], want: { count: "=4", sum: 10, sumOrNull: 10, sumMin2: 10, mean: 2.5, min: 1, max: 4, nunique: "=4", median: 2.5, var1: 5 / 3, var0: 1.25, std1: SQRT(5 / 3), std0: SQRT(1.25) } },
  { id: "ordinary values, Float32", x: "Float32", rows: [["1"], ["2"], ["3"], ["4"]], junk: [["1000"], ["nan"]], want: { count: "=4", sum: 10, sumOrNull: 10, sumMin2: 10, mean: 2.5, min: 1, max: 4, nunique: "=4", median: 2.5, var1: 5 / 3, var0: 1.25, std1: SQRT(5 / 3), std0: SQRT(1.25) } },
  { id: "ordinary values, Decimal(18, 4)", x: "Decimal(18, 4)", rows: [["1"], ["2"], ["3"], ["4"]], junk: [["1000"]], want: { count: "=4", sum: 10, sumOrNull: 10, sumMin2: 10, min: 1, max: 4, nunique: "=4", var1: 5 / 3, var0: 1.25, std1: SQRT(5 / 3), std0: SQRT(1.25) } },
  // S3: NaN is a value. sum, mean and the statistical kernels are NaN; min, max and the median skip it (median of [1, 3] is 2).
  { id: "a NaN among values", x: F, rows: [["1"], ["nan"], ["3"]], junk: [["1000"]], want: { count: "=3", sum: "nan", sumOrNull: "nan", sumMin2: "nan", mean: "nan", min: 1, max: 3, nunique: "=3", median: 2, var1: "nan", var0: "nan", std1: "nan", std0: "nan" } },
  // Only NaN: min, max and the median are NaN, "when there is nothing else"; nunique counts one NaN (S5).
  { id: "only NaN", x: F, rows: [["nan"], [OTHER_NAN]], junk: [["1000"]], want: { count: "=2", sum: "nan", sumOrNull: "nan", sumMin2: "nan", mean: "nan", min: "nan", max: "nan", nunique: "=1", median: "nan", var1: "nan", var0: "nan", std1: "nan", std0: "nan" } },
  { id: "both zeros", x: F, rows: [["0"], ["-0."]], junk: [["1000"], ["nan"]], want: { count: "=2", sum: 0, sumOrNull: 0, sumMin2: 0, mean: 0, min: 0, max: 0, nunique: "=1", median: 0, var1: 0, var0: 0, std1: 0, std0: 0 } },
  // [1, inf]: sums and the mean are inf, as is the R-7 median 1 + 0.5 (inf - 1). A deviation from an infinite mean is inf - inf,
  // so every variance is NaN: the rules are silent on infinities, and this is IEEE arithmetic.
  { id: "an infinity", x: F, rows: [["1"], ["inf"]], junk: [["1000"], ["nan"]], want: { count: "=2", sum: "inf", sumOrNull: "inf", sumMin2: "inf", mean: "inf", min: 1, max: "inf", nunique: "=2", median: "inf", var1: "nan", var0: "nan", std1: "nan", std0: "nan" } },
  // The ends of Int64: the sum is -1 (SumOf keeps 64 bits); the mean -0.5; both deviations are (2^64 - 1)/2, so the sample variance
  // is (2^64 - 1)^2 / 2 and the population one a half of that. The R-7 median is the mean of the two.
  { id: "Int64 at its ends", x: "Int64", rows: [[I64_MAX], [I64_MIN]], junk: [["100"]], want: { count: "=2", sum: "=-1", sumOrNull: "=-1", sumMin2: "=-1", mean: -0.5, min: `=${I64_MIN}`, max: `=${I64_MAX}`, nunique: "=2", median: -0.5, var1: (2 ** 64 - 1) ** 2 / 2, var0: (2 ** 64 - 1) ** 2 / 4, std1: (2 ** 64 - 1) / SQRT(2), std0: (2 ** 64 - 1) / 2 } },
  { id: "UInt64 at its ends", x: "UInt64", rows: [[U64_MAX], ["0"]], junk: [["100"]], want: { count: "=2", sum: `=${U64_MAX}`, sumOrNull: `=${U64_MAX}`, sumMin2: `=${U64_MAX}`, mean: (2 ** 64 - 1) / 2, min: "=0", max: `=${U64_MAX}`, nunique: "=2", median: (2 ** 64 - 1) / 2, var1: (2 ** 64 - 1) ** 2 / 2, var0: (2 ** 64 - 1) ** 2 / 4, std1: (2 ** 64 - 1) / SQRT(2), std0: (2 ** 64 - 1) / 2 } },
  // 2^53 + 1 and 2^53 + 3, which Float64 cannot hold: the sum 2^54 + 4, mean and R-7 median 2^53 + 2 (which it can), deviations
  // ±1, so 2 and 1. Taken as Float64 the values are 2^53 and 2^53 + 4, and the variance would be 8.
  { id: "Int64 past 2^53", x: "Int64", rows: [["9007199254740993"], ["9007199254740995"]], junk: [["100"]], want: { count: "=2", sum: "=18014398509481988", sumOrNull: "=18014398509481988", sumMin2: "=18014398509481988", mean: "=9007199254740994", min: "=9007199254740993", max: "=9007199254740995", nunique: "=2", median: "=9007199254740994", var1: 2, var0: 1, std1: SQRT(2), std0: 1 } },
  // 10^27 + 0.1 and 10^27 + 0.3: deviations ±0.1, so 0.02 and 0.01. As Float64 both are 10^27, and the variance would be 0.
  { id: "Decimal(38, 10) past Float64", x: "Decimal(38, 10)", rows: [["toDecimal128('1000000000000000000000000000.1', 10)"], ["toDecimal128('1000000000000000000000000000.3', 10)"]], junk: [["1000"]], want: { count: "=2", nunique: "=2", var1: 0.02, var0: 0.01, std1: SQRT(0.02), std0: 0.1 } },
  // [127, -128]: sum -1, mean -0.5, deviations 127.5: 2 * 127.5^2 = 32512.5, and 16256.25.
  { id: "Int8 at its ends", x: "Int8", rows: [["127"], ["-128"]], junk: [["100"]], want: { count: "=2", sum: "=-1", sumOrNull: "=-1", sumMin2: "=-1", mean: -0.5, min: "=-128", max: "=127", nunique: "=2", median: -0.5, var1: 32512.5, var0: 16256.25, std1: SQRT(32512.5), std0: 127.5 } },
  // Values far from zero and close to each other: 2^31 - 1 twice and 2^31 - 2. The mean is 2^31 - 4/3 and the deviations 1/3, 1/3
  // and -2/3, whose squares sum to 2/3: 1/3 and 2/9. A Float64 holds every value; what it cannot hold is the mean to more than
  // seven places past the point, so the deviations taken from it carry that error.
  { id: "Int32 near its top, one apart", x: "Int32", rows: [["2147483647"], ["2147483647"], ["2147483646"]], junk: [["100"]], want: { count: "=3", sum: "=6442450940", sumOrNull: "=6442450940", sumMin2: "=6442450940", mean: 6442450940 / 3, min: "=2147483646", max: "=2147483647", nunique: "=2", median: 2147483647, var1: 1 / 3, var0: 2 / 9, std1: SQRT(1 / 3), std0: SQRT(2 / 9) } },
];

// Under `.distinct()`, over the S5 keys: every NaN one value, -0 the value 0. Cases where that changes an answer.
const DISTINCT_ONE: readonly Case[] = [
  ONE.find((c) => c.id === "no rows")!, ONE.find((c) => c.id === "only NULL")!, ONE.find((c) => c.id === "one value")!,
  // [2, 2] is {2}: one value.
  { id: "two equal values", x: F, rows: [["2"], ["2"]], junk: [["1000"], ["nan"]], want: { count: "=1", sum: 2, sumOrNull: 2, sumMin2: null, mean: 2, min: 2, max: 2, nunique: "=1", median: 2, var1: null, var0: 0, std1: null, std0: 0 } },
  ONE.find((c) => c.id === "one NaN")!,
  ONE.find((c) => c.id === "ordinary values and a NULL")!,
  // [1, 1, 2, 0, -0] is {0, 1, 2}: mean 1, squared deviations 1 + 0 + 1 = 2, so 1 and 2/3. By bits it would be four values, mean 0.75.
  { id: "repeats and both zeros", x: F, rows: [["1"], ["1"], ["2"], ["0"], ["-0."]], junk: [["1000"], ["nan"]], want: { count: "=3", sum: 3, sumOrNull: 3, sumMin2: 3, mean: 1, min: 0, max: 2, nunique: "=3", median: 1, var1: 1, var0: 2 / 3, std1: 1, std0: SQRT(2 / 3) } },
  // [NaN, NaN with other bits, 1] is {NaN, 1}: two values.
  { id: "two NaNs of other bits and a value", x: F, rows: [["nan"], [OTHER_NAN], ["1"]], junk: [["1000"]], want: { count: "=2", sum: "nan", sumOrNull: "nan", sumMin2: "nan", mean: "nan", min: 1, max: 1, nunique: "=2", median: 1, var1: "nan", var0: "nan", std1: "nan", std0: "nan" } },
];

// Two arguments: cov1 and cov0 are cov with ddof 1 and 0, corr, and wavg(x, weight y). The sample is joint: a row counts where
// both are not NULL (S21, inside one kernel). A reduction is NULL where it has too few values to be defined (S4: none; S12: fewer
// than ddof + 1), and otherwise what its formula gives in IEEE arithmetic (decision 0041): corr where one side does not vary is
// 0/0, NaN; wavg is Σ(x·w) / Σw, so weights that sum to zero give ±inf by the numerator's sign, or NaN where it is zero too.
const pairEmpty = { cov1: null, cov0: null, corr: null, wavg: null } as const;
const PAIRS: readonly Case[] = [
  { id: "no rows", x: F, y: F, rows: [], junk: [["1000", "1"], ["nan", "1"]], want: pairEmpty },
  { id: "only NULL pairs", x: F, y: F, rows: [["1", "NULL"], ["NULL", "2"]], junk: [["1000", "1"], ["nan", "1"]], want: pairEmpty },
  // Joint: (2, 3) and (4, 7). Deviations (-1, -2) and (1, 2): products 2 + 2 = 4, so 4/1 and 4/2; variances 2 and 8, corr 4/4;
  // wavg (2*3 + 4*7) / (3 + 7). Taken per leaf, the weights would sum to 12.
  { id: "a NULL in one argument and not the other", x: F, y: F, rows: [["1", "NULL"], ["NULL", "2"], ["2", "3"], ["4", "7"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 4, cov0: 2, corr: 1, wavg: 3.4 } },
  // One pair with a NaN or an infinity: under ddof 0 (x - x)(y - y) is NaN; wavg is x·w/w in IEEE arithmetic.
  { id: "one pair with a NaN", x: F, y: F, rows: [["nan", "1"]], junk: [["1000", "1"]], want: { cov1: null, cov0: "nan", corr: null, wavg: "nan" } },
  { id: "one pair with an infinity", x: F, y: F, rows: [["inf", "2"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: null, cov0: "nan", corr: null, wavg: "inf" } },
  { id: "one pair, an infinite weight", x: F, y: F, rows: [["1", "inf"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: null, cov0: "nan", corr: null, wavg: "nan" } },
  { id: "one pair", x: F, y: F, rows: [["3", "5"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: null, cov0: 0, corr: null, wavg: 3 } },
  // x 1..4 (mean 2.5), y 2, 4, 5, 9 (mean 5): products 4.5 + 0.5 + 0 + 6 = 11; squared deviations 5 and 26; corr 11 / sqrt(130);
  // wavg (2 + 8 + 15 + 36) / 20.
  { id: "ordinary pairs", x: F, y: F, rows: [["1", "2"], ["2", "4"], ["3", "5"], ["4", "9"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 11 / 3, cov0: 11 / 4, corr: 11 / SQRT(130), wavg: 61 / 20 } },
  { id: "ordinary pairs, not Nullable", x: "Float64", y: "Float64", rows: [["1", "2"], ["2", "4"], ["3", "5"], ["4", "9"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 11 / 3, cov0: 11 / 4, corr: 11 / SQRT(130), wavg: 61 / 20 } },
  { id: "ordinary pairs, Int32", x: "Int32", y: "Int32", rows: [["1", "2"], ["2", "4"], ["3", "5"], ["4", "9"]], junk: [["100", "1"]], want: { cov1: 11 / 3, cov0: 11 / 4, corr: 11 / SQRT(130), wavg: 61 / 20 } },
  // x does not vary: cov 0, corr 0/0, wavg 2.
  { id: "one side does not vary", x: F, y: F, rows: [["2", "1"], ["2", "2"], ["2", "3"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 0, cov0: 0, corr: "nan", wavg: 2 } },
  { id: "a NaN among values", x: F, y: F, rows: [["1", "1"], ["nan", "2"], ["3", "3"]], junk: [["1000", "1"]], want: { cov1: "nan", cov0: "nan", corr: "nan", wavg: "nan" } },
  // Weights 1 and -1 sum to 0. x 1, 2 and y 1, -1: deviations (-0.5, 1) and (0.5, -1): products -1, so -1 and -0.5; variances 0.5
  // and 2, corr -1. wavg: Σ(x·w) = 1 - 2 = -1 over 0, -inf.
  { id: "weights that sum to zero", x: F, y: F, rows: [["1", "1"], ["2", "-1"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: -1, cov0: -0.5, corr: -1, wavg: "-inf" } },
  // wavg: 0 over 0, NaN; y does not vary, so corr is NaN too.
  { id: "zero weights", x: F, y: F, rows: [["1", "0"], ["2", "0"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 0, cov0: 0, corr: "nan", wavg: "nan" } },
  // Int64 at its top, twice, weighted by itself: wavg is the value; products 2^126 wrap in 64 bits.
  { id: "Int64 at its top, as weight too", x: "Int64", y: "Int64", rows: [[I64_MAX, I64_MAX], [I64_MAX, I64_MAX]], junk: [["100", "1"]], want: { cov1: 0, cov0: 0, corr: "nan", wavg: 2 ** 63 - 1 } },
  // x and y both 2^53 + 1, 2^53 + 3: cov 2 and 1, corr 1; wavg (a² + 4a + 5)/(a + 2) for a = 2^53, which is a + 2 + 1/(a + 2).
  { id: "Int64 past 2^53", x: "Int64", y: "Int64", rows: [["9007199254740993", "9007199254740993"], ["9007199254740995", "9007199254740995"]], junk: [["100", "1"]], want: { cov1: 2, cov0: 1, corr: 1, wavg: "=9007199254740994" } },
  // x (2^64 - 1, 0), weights (2^64 - 1, 1): wavg (2^64 - 1)^2 / 2^64; deviations (2^64 - 1)/2 and (2^64 - 2)/2, products summing to
  // (2^64 - 1)(2^64 - 2)/2; corr 1.
  { id: "UInt64 at its ends", x: "UInt64", y: "UInt64", rows: [[U64_MAX, U64_MAX], ["0", "1"]], junk: [["100", "1"]], want: { cov1: (2 ** 64 - 1) * (2 ** 64 - 2) / 2, cov0: (2 ** 64 - 1) * (2 ** 64 - 2) / 4, corr: 1, wavg: (2 ** 64 - 1) ** 2 / 2 ** 64 } },
  // Weights past 2^53 that cancel: -(2^63 - 1) and 2^63 - 2 sum to -1, and Σ(x·w) is -7(2^63 - 1) + 3(2^63 - 2) = 1 - 2^65, so wavg
  // is 2^65 - 1. x has mean 5 and deviations ±2; y has mean -0.5 and deviations ∓(2^63 - 1.5): a co-moment of 6 - 2^65; corr -1.
  { id: "weights past 2^53 that cancel", x: "Int64", y: "Int64", rows: [["7", "-9223372036854775807"], ["3", "9223372036854775806"]], junk: [["100", "1"]], want: { cov1: 6 - 2 ** 65, cov0: 3 - 2 ** 64, corr: -1, wavg: 2 ** 65 } },
  // Values past 2^64 that differ by one: Σ(x·w) is (2^128 - 1)(-2147483647) + (2^128 - 2)(2147483647) = -2147483647 over weights
  // that sum to 0, -inf. x has deviations ±0.5 and y ∓2147483647: a co-moment of -2147483647; corr -1.
  { id: "UInt128 values that differ by one", x: "UInt128", y: "Int32", rows: [["340282366920938463463374607431768211455", "-2147483647"], ["340282366920938463463374607431768211454", "2147483647"]], junk: [["100", "1"]], want: { cov1: -2147483647, cov0: -1073741823.5, corr: -1, wavg: "-inf" } },
  // An integer beside a float, each way: x 1 and 3 weighted by 0.5 and 1.5 is (0.5 + 4.5) / 2; 0.5 and 1.5 weighted by 1 and 3 is
  // (0.5 + 4.5) / 4. Deviations ±1 and ±0.5: a co-moment of 1; corr 1.
  { id: "an integer weighted by a float", x: "Int64", y: "Float64", rows: [["1", "0.5"], ["3", "1.5"]], junk: [["100", "1"]], want: { cov1: 1, cov0: 0.5, corr: 1, wavg: 2.5 } },
  { id: "a float weighted by an integer", x: "Float64", y: "Int64", rows: [["0.5", "1"], ["1.5", "3"]], junk: [["100", "1"]], want: { cov1: 1, cov0: 0.5, corr: 1, wavg: 1.25 } },
  // The same values far from zero on both sides: a co-moment of 2/3, so 1/3 and 2/9, and corr 1.
  { id: "Int32 near its top, one apart", x: "Int32", y: "Int32", rows: [["2147483647", "2147483647"], ["2147483647", "2147483647"], ["2147483646", "2147483646"]], junk: [["100", "1"]], want: { cov1: 1 / 3, cov0: 2 / 9, corr: 1 } },
  // A spread too small to square: x is 0 and the smallest Float64, 5e-324. Two points with y falling as x rises: corr -1. The
  // square of the deviation of x, about 6e-648, is no Float64 at all. Only corr is asked: the others are single units of the last place.
  { id: "a spread too small to square", x: "Float64", y: "Float64", rows: [["0", "-2.25"], ["5e-324", "-7.75"]], junk: [["1000", "1"], ["nan", "1"]], want: { corr: -1 } },
];

// Under `.distinct()`, over distinct pairs of S5 keys.
const DISTINCT_PAIRS: readonly Case[] = [
  ...["no rows", "only NULL pairs", "a NULL in one argument and not the other", "one pair with a NaN"].map((id) => PAIRS.find((c) => c.id === id)!),
  // {(1, 2), (2, 3), (3, 5)}: x mean 2, y mean 10/3; products 4/3 + 0 + 5/3 = 3, so 1.5 and 1; variances 1 and 7/3; wavg 23/10.
  { id: "a repeated pair", x: F, y: F, rows: [["1", "2"], ["1", "2"], ["2", "3"], ["3", "5"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 1.5, cov0: 1, corr: 1.5 / SQRT(7 / 3), wavg: 2.3 } },
  // {(0, 1), (1, 2)} once -0 is 0: x and y deviations ±0.5, products 0.5, so 0.5 and 0.25; corr 1; wavg 2/3. By bits, three pairs.
  // Every pair distinct, so the answers are the plain ones: wavg's weights sum to zero.
  PAIRS.find((c) => c.id === "weights that sum to zero")!,
  { id: "pairs equal but for the sign of a zero", x: F, y: F, rows: [["0", "1"], ["-0.", "1"], ["1", "2"]], junk: [["1000", "1"], ["nan", "1"]], want: { cov1: 0.5, cov0: 0.25, corr: 1, wavg: 2 / 3 } },
  // Integers one Float64 stands for: {(a, 1), (a + 1, 1), (0, 2)} for a = 2^53 are three pairs. wavg (2a + 1) / 4. x has mean
  // (2a + 1)/3 and y 4/3: the co-moment is -(2a + 1)/3, so -(2a + 1)/6 and -(2a + 1)/9; corr -(2a + 1) / (2√(a² + a + 1)), -1 to
  // thirty places. Told apart as Float64 they are two pairs, {(a, 1), (0, 2)}: wavg a/3, cov -a/2 and -a/4.
  { id: "integer pairs one Float64 stands for", x: "Int64", y: "Int64", rows: [["9007199254740992", "1"], ["9007199254740993", "1"], ["0", "2"], ["0", "2"]], junk: [["100", "1"]], want: { cov1: -(2 ** 54 + 1) / 6, cov0: -(2 ** 54 + 1) / 9, corr: -1, wavg: (2 ** 54 + 1) / 4 } },
];

// ---- candidates --------------------------------------------------------------------------------------------------------

/** What a candidate is given: the argument SQL, its type, and whether it can be NULL. */
interface Arg { readonly sql: string; readonly type: string; readonly nullable: boolean }
const isFloat = (type: string) => /Float/.test(type);
const isInt = (type: string) => /^(Nullable\()?U?Int/.test(type);
const unsigned = (type: string) => /^(Nullable\()?UInt/.test(type);
/** The S5 key of a float (spec S5); anything else is its own key. */
const key = (a: Arg): string => (!isFloat(a.type) ? a.sql : /Float32/.test(a.type) ? `toFloat32(if(isNaN(${a.sql}), nan, ${a.sql} + 0))` : `if(isNaN(${a.sql}), nan, ${a.sql} + 0)`);
/** The exact mean of integers, as the printer writes it (S14). */
const meanArg = (a: Arg): string => (isInt(a.type) && /(32|64)/.test(a.type) ? `to${unsigned(a.type) ? "U" : ""}Int128(${a.sql})` : a.sql);
/** An integer in 256 bits. Inside avgWeighted that is a Float64 (weights.ts); it does not wrap, and distinct integers stay distinct. */
const wide = (a: Arg): string => (isInt(a.type) ? `to${unsigned(a.type) ? "U" : ""}Int256(${a.sql})` : a.sql);
/** An integer as a Float64, which is what avgWeighted makes of one in 256 bits; anything else as it is. */
const float = (a: Arg): string => (isInt(a.type) ? `toFloat64(${a.sql})` : a.sql);
/** Whether an argument is an integer of at most 64 bits: a product of two of them, and a sum of 2^63 such products, fit 256 bits. */
const narrow = (a: Arg): boolean => isInt(a.type) && !/(128|256)/.test(a.type);
/** How many rows the sample of two arguments has: those where neither is NULL, written over what can be NULL only. */
const joint = (x: Arg, y: Arg): string => (x.nullable && y.nullable ? `countIf((${x.sql} IS NOT NULL) AND (${y.sql} IS NOT NULL))` : x.nullable ? `count(${x.sql})` : y.nullable ? `count(${y.sql})` : "count()");

interface Candidate {
  readonly kernel: string;
  readonly id: string;
  /** The form proposed for the kernel, against the alternatives that show why it is that one. */
  readonly proposed: boolean;
  readonly one?: (x: Arg) => string;
  readonly two?: (x: Arg, y: Arg) => string;
  /** Under `.distinct()`. */
  readonly distinct?: boolean;
}
const P = "{p:Float64}";
const K = "{k:UInt64}";
const K1 = "{k1:UInt64}";
const CANDIDATES: readonly Candidate[] = [
  { kernel: "count", id: "count(x)", proposed: true, one: (x) => `count(${x.sql})` },
  { kernel: "sum", id: "ifNull(sum(x), 0)", proposed: true, one: (x) => `ifNull(sum(${x.sql}), 0)` },
  { kernel: "sumOrNull", id: "sumOrNull(x)", proposed: false, one: (x) => `sumOrNull(${x.sql})` },
  // sumOrNull() is sum({ minCount: 1 }): one node, one form.
  { kernel: "sumOrNull", id: "if(count(x) >= k, ifNull(sum(x), 0), NULL), k = 1", proposed: true, one: (x) => `if(count(${x.sql}) >= ${K1}, ifNull(sum(${x.sql}), 0), NULL)` },
  { kernel: "sumMin2", id: "if(count(x) >= k, ifNull(sum(x), 0), NULL)", proposed: true, one: (x) => `if(count(${x.sql}) >= ${K}, ifNull(sum(${x.sql}), 0), NULL)` },
  { kernel: "mean", id: "avgOrNull(x)", proposed: true, one: (x) => `avgOrNull(${meanArg(x)})` },
  { kernel: "min", id: "minOrNull(x)", proposed: true, one: (x) => `minOrNull(${x.sql})` },
  { kernel: "max", id: "maxOrNull(x)", proposed: true, one: (x) => `maxOrNull(${x.sql})` },
  { kernel: "nunique", id: "uniqExact(key(x))", proposed: true, one: (x) => `uniqExact(${key(x)})` },
  { kernel: "median", id: "quantileExactInclusiveOrNull(p)(x)", proposed: true, one: (x) => `quantileExactInclusiveOrNull(${P})(${x.sql})` },
  { kernel: "var1", id: "varSampStable(x)", proposed: false, one: (x) => `varSampStable(${x.sql})` },
  { kernel: "var1", id: "if(count(x) >= 2, varSampStable(x), NULL)", proposed: true, one: (x) => `if(count(${x.sql}) >= 2, varSampStable(${x.sql}), NULL)` },
  // Integers summed exactly in 256 bits, n·Σx² − (Σx)² over n(n − 1), rounded once each side: the stable variant for anything else.
  { kernel: "var1", id: "exact over Int256 for an integer, else if(count(x) >= 2, varSampStable(x), NULL)", proposed: false, one: (x) => (isInt(x.type) ? `if(count(${x.sql}) >= 2, toFloat64(toInt256(count(${x.sql})) * sum(${wide(x)} * ${wide(x)}) - sum(${wide(x)}) * sum(${wide(x)})) / toFloat64(count(${x.sql}) * (count(${x.sql}) - 1)), NULL)` : `if(count(${x.sql}) >= 2, varSampStable(${x.sql}), NULL)`) },
  { kernel: "var0", id: "varPopStable(x)", proposed: false, one: (x) => `varPopStable(${x.sql})` },
  // 26.8 gives 0 for the population variance of one NaN or one infinity. Adding the value times 0, which is 0 for a finite value and
  // NaN otherwise, makes one value (x - x)²; from two values on the variance is NaN already wherever a value is not finite.
  { kernel: "var0", id: "if(count(x) >= 1, varPopStable(x) + any(toFloat64(x) * 0), NULL)", proposed: true, one: (x) => `if(count(${x.sql}) >= 1, varPopStable(${x.sql}) + any(toFloat64(${x.sql}) * 0), NULL)` },
  { kernel: "var0", id: "if(count(x) >= 1, varPopStable(x), NULL)", proposed: false, one: (x) => `if(count(${x.sql}) >= 1, varPopStable(${x.sql}), NULL)` },
  { kernel: "std1", id: "if(count(x) >= 2, stddevSampStable(x), NULL)", proposed: true, one: (x) => `if(count(${x.sql}) >= 2, stddevSampStable(${x.sql}), NULL)` },
  { kernel: "std0", id: "if(count(x) >= 1, stddevPopStable(x) + any(toFloat64(x) * 0), NULL)", proposed: true, one: (x) => `if(count(${x.sql}) >= 1, stddevPopStable(${x.sql}) + any(toFloat64(${x.sql}) * 0), NULL)` },
  { kernel: "std0", id: "if(count(x) >= 1, stddevPopStable(x), NULL)", proposed: false, one: (x) => `if(count(${x.sql}) >= 1, stddevPopStable(${x.sql}), NULL)` },
  { kernel: "cov1", id: "covarSampStable(x, y)", proposed: false, two: (x, y) => `covarSampStable(${x.sql}, ${y.sql})` },
  { kernel: "cov1", id: "if(joint >= 2, covarSampStable(x, y), NULL)", proposed: true, two: (x, y) => `if(${joint(x, y)} >= 2, covarSampStable(${x.sql}, ${y.sql}), NULL)` },
  { kernel: "cov0", id: "if(joint >= 1, covarPopStable(x, y) + any(toFloat64(x) * 0 + toFloat64(y) * 0), NULL)", proposed: true, two: (x, y) => `if(${joint(x, y)} >= 1, covarPopStable(${x.sql}, ${y.sql}) + any(toFloat64(${x.sql}) * 0 + toFloat64(${y.sql}) * 0), NULL)` },
  { kernel: "cov0", id: "if(joint >= 1, covarPopStable(x, y), NULL)", proposed: false, two: (x, y) => `if(${joint(x, y)} >= 1, covarPopStable(${x.sql}, ${y.sql}), NULL)` },
  { kernel: "corr", id: "corrStable(x, y)", proposed: false, two: (x, y) => `corrStable(${x.sql}, ${y.sql})` },
  { kernel: "corr", id: "if(joint >= 2, corrStable(x, y), NULL)", proposed: true, two: (x, y) => `if(${joint(x, y)} >= 2, corrStable(${x.sql}, ${y.sql}), NULL)` },
  { kernel: "wavg", id: "avgWeightedOrNull(x, w)", proposed: false, two: (x, w) => `avgWeightedOrNull(${x.sql}, ${w.sql})` },
  { kernel: "wavg", id: "avgWeightedOrNull(float x, float w)", proposed: true, two: (x, w) => `avgWeightedOrNull(${float(x)}, ${float(w)})` },
  { kernel: "wavg", id: "avgWeightedOrNull(wide x, wide w)", proposed: false, two: (x, w) => `avgWeightedOrNull(${wide(x)}, ${wide(w)})` },
  { kernel: "wavg", id: "if(joint >= 1, avgWeighted(float x, float w), NULL)", proposed: false, two: (x, w) => `if(${joint(x, w)} >= 1, avgWeighted(${float(x)}, ${float(w)}), NULL)` },
  // Two integers of at most 64 bits multiplied and summed in 256 bits, the weights summed where x is present, each sum then a
  // Float64: the quotient of the exact sums. Anything else as proposed.
  { kernel: "wavg", id: "sums exact in 256 bits for integers of at most 64 bits, else avgWeightedOrNull(float x, float w)", proposed: false, two: (x, w) => (narrow(x) && narrow(w) ? `toFloat64(sumOrNull(toInt256(${x.sql}) * toInt256(${w.sql}))) / toFloat64(sum(${x.nullable ? `if(${x.sql} IS NULL, NULL, toInt256(${w.sql}))` : `toInt256(${w.sql})`}))` : `avgWeightedOrNull(${float(x)}, ${float(w)})`) },
  // Under .distinct(), over S5 keys.
  { kernel: "count", id: "uniqExact(key(x))", proposed: true, distinct: true, one: (x) => `uniqExact(${key(x)})` },
  { kernel: "sum", id: "ifNull(sumDistinct(key(x)), 0)", proposed: true, distinct: true, one: (x) => `ifNull(sumDistinct(${key(x)}), 0)` },
  { kernel: "sum", id: "ifNull(sumDistinct(x), 0)", proposed: false, distinct: true, one: (x) => `ifNull(sumDistinct(${x.sql}), 0)` },
  { kernel: "sumOrNull", id: "sumDistinctOrNull(key(x))", proposed: false, distinct: true, one: (x) => `sumDistinctOrNull(${key(x)})` },
  { kernel: "sumOrNull", id: "if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL), k = 1", proposed: true, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= ${K1}, ifNull(sumDistinct(${key(x)}), 0), NULL)` },
  { kernel: "sumOrNull", id: "sumOrNullDistinct(key(x))", proposed: false, distinct: true, one: (x) => `sumOrNullDistinct(${key(x)})` },
  { kernel: "sumMin2", id: "if(uniqExact(key(x)) >= k, ifNull(sumDistinct(key(x)), 0), NULL)", proposed: true, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= ${K}, ifNull(sumDistinct(${key(x)}), 0), NULL)` },
  { kernel: "mean", id: "avgDistinctOrNull(key(x))", proposed: true, distinct: true, one: (x) => `avgDistinctOrNull(${meanArg({ ...x, sql: key(x) })})` },
  { kernel: "mean", id: "avgOrNullDistinct(key(x))", proposed: false, distinct: true, one: (x) => `avgOrNullDistinct(${meanArg({ ...x, sql: key(x) })})` },
  { kernel: "mean", id: "avgDistinctOrNull(x)", proposed: false, distinct: true, one: (x) => `avgDistinctOrNull(${meanArg(x)})` },
  { kernel: "min", id: "minOrNull(x)", proposed: true, distinct: true, one: (x) => `minOrNull(${x.sql})` },
  { kernel: "max", id: "maxOrNull(x)", proposed: true, distinct: true, one: (x) => `maxOrNull(${x.sql})` },
  { kernel: "nunique", id: "uniqExact(key(x))", proposed: true, distinct: true, one: (x) => `uniqExact(${key(x)})` },
  { kernel: "median", id: "quantileExactInclusiveDistinctOrNull(p)(key(x))", proposed: true, distinct: true, one: (x) => `quantileExactInclusiveDistinctOrNull(${P})(${key(x)})` },
  { kernel: "var1", id: "if(uniqExact(key(x)) >= 2, varSampStableDistinct(key(x)), NULL)", proposed: true, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= 2, varSampStableDistinct(${key(x)}), NULL)` },
  { kernel: "var0", id: "if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)) + any(toFloat64(key(x)) * 0), NULL)", proposed: true, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= 1, varPopStableDistinct(${key(x)}) + any(toFloat64(${key(x)}) * 0), NULL)` },
  { kernel: "var0", id: "if(uniqExact(key(x)) >= 1, varPopStableDistinct(key(x)), NULL)", proposed: false, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= 1, varPopStableDistinct(${key(x)}), NULL)` },
  { kernel: "std1", id: "if(uniqExact(key(x)) >= 2, stddevSampStableDistinct(key(x)), NULL)", proposed: true, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= 2, stddevSampStableDistinct(${key(x)}), NULL)` },
  { kernel: "std0", id: "if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)) + any(toFloat64(key(x)) * 0), NULL)", proposed: true, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= 1, stddevPopStableDistinct(${key(x)}) + any(toFloat64(${key(x)}) * 0), NULL)` },
  { kernel: "std0", id: "if(uniqExact(key(x)) >= 1, stddevPopStableDistinct(key(x)), NULL)", proposed: false, distinct: true, one: (x) => `if(uniqExact(${key(x)}) >= 1, stddevPopStableDistinct(${key(x)}), NULL)` },
  { kernel: "cov1", id: "if(uniqExact(kx, ky) >= 2, covarSampStableDistinct(kx, ky), NULL)", proposed: true, distinct: true, two: (x, y) => `if(uniqExact(${key(x)}, ${key(y)}) >= 2, covarSampStableDistinct(${key(x)}, ${key(y)}), NULL)` },
  { kernel: "cov0", id: "if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky) + any(toFloat64(kx) * 0 + toFloat64(ky) * 0), NULL)", proposed: true, distinct: true, two: (x, y) => `if(uniqExact(${key(x)}, ${key(y)}) >= 1, covarPopStableDistinct(${key(x)}, ${key(y)}) + any(toFloat64(${key(x)}) * 0 + toFloat64(${key(y)}) * 0), NULL)` },
  { kernel: "cov0", id: "if(uniqExact(kx, ky) >= 1, covarPopStableDistinct(kx, ky), NULL)", proposed: false, distinct: true, two: (x, y) => `if(uniqExact(${key(x)}, ${key(y)}) >= 1, covarPopStableDistinct(${key(x)}, ${key(y)}), NULL)` },
  { kernel: "corr", id: "if(uniqExact(kx, ky) >= 2, corrStableDistinct(kx, ky), NULL)", proposed: true, distinct: true, two: (x, y) => `if(uniqExact(${key(x)}, ${key(y)}) >= 2, corrStableDistinct(${key(x)}, ${key(y)}), NULL)` },
  { kernel: "corr", id: "if(uniqExact(x, y) >= 2, corrStableDistinct(x, y), NULL)", proposed: false, distinct: true, two: (x, y) => `if(uniqExact(${x.sql}, ${y.sql}) >= 2, corrStableDistinct(${x.sql}, ${y.sql}), NULL)` },
  { kernel: "wavg", id: "avgWeightedDistinctOrNull(wide kx, wide kw)", proposed: true, distinct: true, two: (x, w) => `avgWeightedDistinctOrNull(${wide({ ...x, sql: key(x) })}, ${wide({ ...w, sql: key(w) })})` },
  { kernel: "wavg", id: "avgWeightedDistinctOrNull(x, w)", proposed: false, distinct: true, two: (x, w) => `avgWeightedDistinctOrNull(${wide(x)}, ${wide(w)})` },
  { kernel: "wavg", id: "avgWeightedDistinctOrNull(float kx, float kw)", proposed: false, distinct: true, two: (x, w) => `avgWeightedDistinctOrNull(${float({ ...x, sql: key(x) })}, ${float({ ...w, sql: key(w) })})` },
];

// ---- the run ------------------------------------------------------------------------------------------------------------

const db = new Engine();
const version = db.version();
const embedded = !process.env["CHDF_ENGINE_URL"];
const has = (name: string) => db.query("SELECT count() AS n FROM system.settings WHERE name = {n:String}", { n: name })[0]?.["n"] === "1";
const oldAnalyzer = db.query("SELECT is_obsolete AS o FROM system.settings WHERE name = 'enable_analyzer'")[0]?.["o"] === "0";
/**
 * The profiles: the server's own settings; aggregate_functions_null_for_empty both ways (S4); every expression and aggregate compiled
 * at first sight (E18); the old analyzer where the server has it; and the fusing of sum, count and avg of one argument into one
 * function (`optimize_syntax_fuse_functions`), which is on by default on 26.8 and 26.11, turned off.
 */
const COMPILED = { min_count_to_compile_expression: "0", ...(has("min_count_to_compile_aggregate_expression") ? { min_count_to_compile_aggregate_expression: "0" } : {}) };
const PROFILES: readonly Record<string, string>[] = [
  ...(oldAnalyzer ? ["1", "0"] : [undefined]).flatMap((analyzer) => [{}, COMPILED].flatMap((compiled) => ["0", "1"].map((nfe) => ({ ...(analyzer ? { enable_analyzer: analyzer } : {}), ...compiled, aggregate_functions_null_for_empty: nfe })))),
  ...(oldAnalyzer ? ["1", "0"] : [undefined]).map((analyzer) => ({ ...(analyzer ? { enable_analyzer: analyzer } : {}), optimize_syntax_fuse_functions: "0" })),
];

db.exec("DROP DATABASE IF EXISTS `e19`");
db.exec("CREATE DATABASE `e19`");
const ENGINES = [{ id: "Memory", sql: "Memory" }, { id: "MergeTree", sql: "MergeTree ORDER BY tuple()" }] as const;
let tables = 0;
interface Table { readonly name: string; readonly where: boolean }
/** Two tables for a case on each engine: its rows, and its rows beside the junk the condition removes. */
function load(c: Case): { plain: Table; where: Table }[] {
  return ENGINES.map((engine) => {
    const make = (where: boolean): Table => {
      const name = `t${tables++}`;
      const cols = c.y ? `\`x\` ${c.x}, \`y\` ${c.y}` : `\`x\` ${c.x}`;
      db.exec(`CREATE TABLE \`e19\`.\`${name}\` (\`g\` UInt8, \`k\` UInt8, ${cols}) ENGINE = ${engine.sql}`);
      const rows = [...c.rows.map((r) => [1, ...r]), ...(where ? c.junk.map((r) => [0, ...r]) : [])];
      if (rows.length) db.exec(`INSERT INTO \`e19\`.\`${name}\` VALUES ${rows.map((r) => `(1, ${r.join(", ")})`).join(", ")}`);
      return { name, where };
    };
    return { plain: make(false), where: make(true) };
  });
}

const parse = (v: string | null): Want => {
  if (v === null) return null;
  if (/^-?nan$/.test(v)) return "nan";
  if (v === "inf" || v === "-inf") return v;
  return /^-?\d+$/.test(v) ? `=${v}` : Number(v);
};
function agrees(got: string | null, want: Want): boolean {
  const g = parse(got);
  if (want === null || want === "nan" || want === "inf" || want === "-inf") return g === want;
  if (g === null || g === "nan" || g === "inf" || g === "-inf") return false;
  if (typeof want === "string") return typeof g === "string" ? BigInt(g.slice(1)) === BigInt(want.slice(1)) : Number(want.slice(1)) === g;
  const n = typeof g === "string" ? Number(g.slice(1)) : g;
  return n === want || Math.abs(n - want) <= 1e-12 * Math.max(Math.abs(n), Math.abs(want));
}

/** One form under one set of combinators: for each input, each verdict with where it was given (profile, table, grouped or not). */
interface Cell { readonly kernel: string; readonly form: string; readonly proposed: boolean; readonly combinators: string; asked: number; right: number; readonly inputs: Map<string, Map<string, string[]>>; readonly types: Set<string> }
const cells = new Map<string, Cell>();
const started = Date.now();
const groups = [
  { cases: ONE, distinct: false }, { cases: DISTINCT_ONE, distinct: true }, { cases: PAIRS, distinct: false }, { cases: DISTINCT_PAIRS, distinct: true },
] as const;
const loaded = new Map<Case, { plain: Table; where: Table }[]>();
for (const group of groups) for (const c of group.cases) if (!loaded.has(c)) loaded.set(c, load(c));

for (const profile of PROFILES) {
  const label = Object.entries(profile).map(([k, v]) => `${k}=${v}`).join(",") || "defaults";
  for (const group of groups) {
    for (const candidate of CANDIDATES.filter((x) => !!x.distinct === group.distinct && !!x.two === group.cases.some((c) => c.y))) {
      for (const where of [false, true]) {
        const combinators = [where ? "where" : "", group.distinct ? "distinct" : ""].filter(Boolean).join("+") || "none";
        const id = `${candidate.kernel}|${candidate.id}|${combinators}`;
        const cell = cells.get(id) ?? (cells.set(id, { kernel: candidate.kernel, form: candidate.id, proposed: candidate.proposed, combinators, asked: 0, right: 0, inputs: new Map(), types: new Set() }), cells.get(id)!);
        for (const c of group.cases) {
          const want = c.want[candidate.kernel];
          if (want === undefined) continue;
          for (const [e, pair] of (loaded.get(c) ?? []).entries()) {
            const table = where ? pair.where : pair.plain;
            const cond = "(_chdf_0.`k` = {c:UInt8})";
            const arg = (col: "x" | "y", type: string): Arg => (where ? { sql: `if(${cond}, _chdf_0.\`${col}\`, NULL)`, type, nullable: true } : { sql: `_chdf_0.\`${col}\``, type, nullable: /^Nullable/.test(type) });
            const x = arg("x", c.x);
            const measure = candidate.two ? candidate.two(x, arg("y", c.y!)) : candidate.one!(x);
            for (const keyed of [false, true]) {
              const sql = keyed ? `SELECT _chdf_0.\`g\` AS \`g\`, ${measure} AS \`z\` FROM \`e19\`.\`${table.name}\` AS _chdf_0 GROUP BY _chdf_0.\`g\`` : `SELECT ${measure} AS \`z\` FROM \`e19\`.\`${table.name}\` AS _chdf_0`;
              const rowsDue = keyed ? (c.rows.length || where ? 1 : 0) : 1;
              cell.asked++;
              let verdict: string;
              try {
                const { rows, types } = db.typed(sql, { p: "0.5", k: "2", k1: "1", c: "1" }, profile);
                cell.types.add(`${c.x}${c.y ? `, ${c.y}` : ""} -> ${types["z"]}`);
                verdict = rows.length !== rowsDue ? `${rows.length} rows where ${rowsDue} is due` : rowsDue === 0 || agrees(rows[0]!["z"] ?? null, want) ? "right" : `${JSON.stringify(rows[0]!["z"] ?? null)} where ${JSON.stringify(want)} is due`;
              } catch (error) {
                verdict = /Code: \d+\. DB::Exception: .{0,140}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 200);
              }
              if (verdict === "right") cell.right++;
              const verdicts = cell.inputs.get(c.id) ?? (cell.inputs.set(c.id, new Map()), cell.inputs.get(c.id)!);
              const places = verdicts.get(verdict) ?? (verdicts.set(verdict, []), verdicts.get(verdict)!);
              places.push(`${label} / ${ENGINES[e]!.id} / ${keyed ? "grouped" : "no key"}`);
            }
          }
        }
      }
    }
  }
  process.stderr.write(`${label}: done at ${((Date.now() - started) / 1000).toFixed(0)} s\n`);
}
db.exec("DROP DATABASE `e19`");

const out = {
  engine: embedded ? `embedded ${version}` : `ClickHouse ${version}`,
  date: new Date().toISOString().slice(0, 10),
  profiles: PROFILES.map((p) => Object.entries(p).map(([k, v]) => `${k}=${v}`).join(",") || "defaults"),
  // An input whose every statement gave one verdict has that verdict; otherwise each verdict says where it was given.
  cells: [...cells.values()].map((c) => ({
    kernel: c.kernel, form: c.form, proposed: c.proposed, combinators: c.combinators, asked: c.asked, right: c.right,
    inputs: Object.fromEntries([...c.inputs].map(([input, verdicts]) => [input, verdicts.size === 1 ? [...verdicts.keys()][0] : Object.fromEntries([...verdicts].map(([v, where]) => [v, v === "right" ? where.length : where]))])),
    types: [...c.types].sort(),
  })),
};
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/${embedded ? "embedded" : version}.json`, import.meta.url), JSON.stringify(out) + "\n");
const asked = out.cells.reduce((n, c) => n + c.asked, 0);
const right = out.cells.reduce((n, c) => n + c.right, 0);
console.log(`${out.engine}: ${asked} statements over ${out.profiles.length} profiles, ${right} right, in ${((Date.now() - started) / 1000).toFixed(0)} s`);
for (const c of out.cells.filter((c) => c.right < c.asked)) console.log(`${c.proposed ? "PROPOSED " : "         "}${c.kernel} ${c.combinators} ${c.form}: ${c.right}/${c.asked}; ${Object.entries(c.inputs).filter(([, v]) => v !== "right").map(([i, v]) => `${i}: ${typeof v === "string" ? v : Object.keys(v as object).filter((k) => k !== "right").join(" / ")}`).join(" | ")}`);
