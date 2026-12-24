# Decision 0199: `A-DECIMAL-SCALE` Advisory and Scale Guidance for Decimal Division, `mean`, and `wavg`

- **Date:** 2026-12-23
- **Status:** Accepted
- **Related:** Issue #600 (builds on decision 0045, #180)
- **Authority:** `spec/spec.md` (S13, §13), `spec/contracts.ts`, `LAWS.md`

## Context

Issue #600 found that a ratio of two `Decimal(18, 2)` sums (for example, `r.late_amount.sum().div(r.amount.sum())` with `1.40 / 500.00`) rounds silently to two decimal places (`0.00` instead of `0.0028`) with no advisory, and that multiplying the rounded result by `100` produces `0.0000`, which looks exact to four places. Similarly, `count()` over a `Decimal(18, 0)` sum rounds `3 / 5` to `1`, and `mean()` of a `Decimal(18, 0)` column rounds `1, 2, 2` to `2`.

Rule S13 (decision 0045) intentionally keeps the dividend's scale (or the divisor's scale when the dividend is an integer) for decimal division, and keeps the value column's scale for decimal `mean()` and `wavg()`. Changing that rule would break exact fixed-scale division such as unit prices or `amount / 3`. However, two ergonomics defects made the rounding surprising:

1. `advise()` emitted nothing when dividing a `Decimal` or integer by a non-literal `Decimal` whose result kept few decimal places.
2. The guide entries (`spec/data/docs.json`) for `div`, `mean`, and `wavg` did not state how many decimal places the result keeps or how to keep more by casting first.

## Decision

1. **Add `A-DECIMAL-SCALE` advisory code (`spec/contracts.ts`, `spec/spec.md` S13 / §13, `spec/data/errors.json`, `spec/data/fixes.json`):**
   - During Pass 1 binding (`src/bind.ts`, `case "decimalDiv":`) with advice enabled, emit `A-DECIMAL-SCALE` once per plan node when:
     - the divisor's resolved type is `decimal` (`den.rt.kind === "decimal"`),
     - the divisor is not a literal (`node.den.kind !== "lit"`), and
     - the resulting scale is fewer than 4 decimal places (`made.node.scale < 4`).
   - Message: ``Decimal division (${num.rt.text} / ${den.rt.text}) keeps only ${made.node.scale} decimal place${made.node.scale === 1 ? "" : "s"} (S13), which can round ratios or shares.``
   - Fix suggestion: `Cast the dividend to Float64 or a wider Decimal such as .cast(t.Decimal(18, 6)) before calling div().`
   - Stay silent for literal divisors (e.g., `r.amount.div(3)`, `r.amount.div("2.00")`, `r.amount.div(lit(3, t.Decimal(18, 2)))`), non-decimal divisors (`Decimal / Int`), results with scale `>= 4`, and `Float64` casts (which lower to plain `DIV` rather than `decimalDiv`).
   - Because formula `/` lowers to `div()` (`decimalDiv`), formula expressions such as ``expr`sum(late_amount) / sum(amount)` `` emit the advisory identically to the fluent API.
2. **Keep S13 division/mean/wavg scale semantics unchanged:**
   - Do not change SQL output, result types, or rounding rules for `div`, `mean`, or `wavg`.
3. **Clarify decimal-places rules and casting in the guide (`spec/data/docs.json`):**
   - `operators.div`: state that decimal division keeps the decimal places of the dividend (or of the divisor when the dividend is an integer, S13), and that casting the dividend to `Float64` or a wider `Decimal` keeps more places.
   - `operators.mean`: state that on a `Decimal` column, `mean()` keeps the column's decimal places (S13); cast the column first to keep more places.
   - `operators.wavg`: keep the existing first sentence verbatim and append that on a `Decimal` value column, the result keeps the value column's decimal places (S13); cast the value column first to keep more.

## Evidence

Verified by unit tests in `test/bind.test.ts` (fluent ratio, formula ratio, integer `count()` over `Decimal(18, 0)` sum, `.cast(t.Decimal(18, 6))` and `.cast(t.Float64)` suppression, literal and non-decimal divisor suppression, and per-node deduplication) and `test/guide.test.ts` (`div`, `mean`, and `wavg` docs, verbatim `wavg` first sentence, and code count), plus `spec`/`data`/`docs` gate checks.

## Consequences

- Callers computing ratios or shares over low-scale `Decimal` columns get a clear, non-breaking advisory naming the kept decimal places and the cast workaround, without false positives on literal divisors such as `amount / 3` or `Decimal / Int`.
- `A-DECIMAL-SCALE` increases the documented error/advisory code count from 46 to 47.
- S13 arithmetic and existing compiled SQL remain byte-identical.
