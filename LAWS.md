# LAWS.md

**Status: adopted.** Transcribed from `spec/spec.md` §2 and §7 and adopted with the baseline in decision 0001 on 2026-11-25. This file is authoritative: whenever a row here and the spec disagree, the spec has a defect.

**When a check fails, change the code—never the law.** Anyone, including an agent, may write code and checks. Adding or tightening a row requires a decision record. Weakening or removing a row requires the repository owner's approval, because the party whose code fails a check must not be the one to relax it.

**How to read a row.** Each row states a quantified invariant, the required strength of evidence, the check ID that provides that evidence, and the milestone by which the check must pass. A check ID maps to tests whose names declare the covered laws or rules and their evidence level: `L1 [fixture]: …`, `S3, S11 [fixture]: …`, `L15 [property]: …`. The `laws` gate (`tools/laws.ts`, spec §14) maps `laws/L01-explicit-execution` to tests naming `L1` and `semantics/S03` to tests naming `S3`. Only tests that ran and passed in the current gate run count, and only at their declared evidence level: a row requiring `property` is not satisfied by a `[fixture]` test, and a row requiring `property, fixture` needs at least one passing test of each kind. The gate prints one status line per row.

| Evidence | Means |
| :-- | :-- |
| proof | Machine-checked proof. None yet (spec O-18). |
| property | Checked over generated inputs with shrinking. |
| fixture | Checked over pinned test cases whose expected values were reviewed by a human. |
| review | Reviewed by a human. No law may rely on review alone. |

**`fixture` evidence inside and outside `fixtures/` (decisions 0024, 0044, 0102).** Owner-reviewed computed cases under `fixtures/` (guarded by `fixtures/reviewed.json`) provide `fixture` evidence directly for the rules they cover (`test/fixtures.test.ts`; `L5` remains on wire-codec tests, `L9` remains on multi-profile matrix verification, and uncomputed waiting cases claim no evidence). For rules without a computed case under `fixtures/` yet, `[fixture]` on a test outside `fixtures/` retains the PR-reviewed reading until a reviewed case is added under `fixtures/`.

**When a row is due.** `Due M1A` means the check must pass before M1A can be marked closed. Milestone completion is recorded in one place, on the next line.

**Last milestone closed: M5.**

Closing a milestone requires updating that line to name it, and nothing else counts. Because this file is under the spec lock, updating it requires a decision record. The `laws` gate fails if any row due at or before the named milestone does not pass at its required evidence level, so a milestone cannot close before its checks pass. Milestones close in roadmap order (spec §15): M0, M1A, M1B, M1C, M2, M3, M4, M5, M6. `none` means M0 is in progress and no row is due yet. Run `node tools/laws.ts --at M1A` to see what closing M1A requires.

**Checks due in two milestones are split into two rows.** The base row keeps the law ID and covers every part except the split-out part. The second row repeats the statement verbatim and adds a suffix to its ID, check path, and due column (for example, `L8/wire`). Only tests that explicitly name the suffixed ID (`L8/wire [property]: …`) satisfy the split row; a test naming `L8` does not cover `L8/wire`.

**Passing checks stay pinned.** All currently passing rows are pinned in `tools/laws-checked.txt`. The gate fails if a pinned row stops passing at its required evidence level, regardless of whether its milestone is due yet.

---

## Laws

| | For all … | … it holds that | Evidence | Check | Due |
| :-- | :-- | :-- | :-- | :-- | :-- |
| L1 | frames `f` and expressions that are not named terminals | no request is made, and `await f` resolves to `f` | fixture | `laws/L01-explicit-execution` | M1A |
| L2 | catalog and column namespaces `N` | `N` is frozen, has a null prototype, and contains own data properties only; no verb, accessor, or pack name appears as a property of `N` | fixture | `laws/L02-pure-namespaces` | M1A |
| L3 | plans `p` | compiling `p` with rewrites produces the same rows as compiling `p` without rewrites | property | `laws/L03-rewrites-preserve` | M1A |
| L4 | plans `p` and codecs `a`, `b` | the table returned under `a` equals the table returned under `b`: same column names, order, and type strings, same row count, and equal values in every cell | property | `laws/L04-codec-transparency` | M1C |
| L5 | values `v` of any non-float type | `v` arrives exact and never passes through an IEEE 754 double | fixture | `laws/L05-lossless-numerics` | M1C |
| L6 | results `t` | `t.meta.complete` is `true` only when the server could not have truncated the result silently | fixture | `laws/L06-completeness` | M1C for the truncation probe |
| L6/overflow | results `t` | `t.meta.complete` is `true` only when the server could not have truncated the result silently | fixture | `laws/L06-completeness/overflow` | M3 for the overflow matrix |
| L7 | plans containing an order-dependent node `n` | the plan compiles only if `n` has a total order (spec §8.4) | fixture | `laws/L07-total-order` | M1A |
| L8 | values, identifiers, and type strings sent to the server | values travel as bound parameters; identifiers come from the catalog or match the identifier grammar and are quoted; type strings match the type grammar; raw SQL appears only in explicitly marked nodes | property | `laws/L08-no-splices` | M1A |
| L8/wire | values, identifiers, and type strings sent to the server | values travel as bound parameters; identifiers come from the catalog or match the identifier grammar and are quoted; type strings match the type grammar; raw SQL appears only in explicitly marked nodes | property | `laws/L08-no-splices/wire` | M1C on the wire |
| L9 | fixtures `x` and settings profiles `s` in the test matrix | running `x` under `s` produces the same result as running `x` under default settings | fixture | `laws/L09-setting-independence` | M1A |
| L10 | public functions that do not return a Promise | they complete even with `fetch`, `Date.now`, `Math.random`, timers, and storage removed | fixture | `laws/L10-pure-builders` | M1A |
| L11 | plans loaded from outside the running program | the plan is validated against the closed node set and never executed on arrival; no derived fields are trusted; safe mode rejects raw SQL and functions outside the allow-list | fixture | `laws/L11-explicit-authority` | M1A |
| L12 | verbs `v` and input role sets `R` | the output roles match the rules in `verbs.json` for `v`, and every role in `R` that is not preserved is reported as dropped | property | `laws/L12-roles-closed` | M1A |
| L12/time | verbs `v` and input role sets `R` | the output roles match the rules in `verbs.json` for `v`, and every role in `R` that is not preserved is reported as dropped | property | `laws/L12-roles-closed/time` | M2 for the time verbs |
| L13 | plans of `n` nodes | compilation runs in a fixed number of passes taking time linear in `n` times the live frame width, and plans exceeding the node or depth limit are rejected | property, fixture | `laws/L13-bounded` | M1A |
| L14 | literals and bound values `x` paired with a column `c` | values outside a closed domain fail compilation; values outside a declared list or a complete observed list compile with an advisory; observed values never enter a plan, result schema, or manifest; every value list records its standing, completeness, read time, and identity | property, fixture | `laws/L14-known-values` | M1A |
| L14/observed | literals and bound values `x` paired with a column `c` | values outside a closed domain fail compilation; values outside a declared list or a complete observed list compile with an advisory; observed values never enter a plan, result schema, or manifest; every value list records its standing, completeness, read time, and identity | property, fixture | `laws/L14-known-values/observed` | M3 for observed lists |
| L15 | plans, catalog facts, bindings, capability sets, codecs, `now` timestamps, and compiler versions | `sql()` is a pure function of those seven inputs and nothing else; equal inputs produce byte-identical `sql`, `wireSql`, `params`, and `settings` | property, fixture | `laws/L15-compile-is-a-function` | M1A |
| L16 | serialized wire and catalog artifacts (`CatalogSnapshot`, `Plan`, `SealManifest`, `EndpointSpec`) | `snapshotVersion` (`"1.0"`), `irVersion` (`"1.0.0"`), `sealVersion` (`"1.0"`), and `schemaVersion` (`"1.0"`) are frozen with verified backward-compatible migration from `0.5` | fixture | `laws/L16-wire-versions` | M6 |
| L17 | public entry points, CLI surfaces, error codes, and support windows | `docs/semver.md` is published and linked from `README.md`, `CHANGELOG.md`, and `spec/spec.md`, classifying every `package.json` export listed in `spec/data/subpaths.json` as stable or experimental alongside non-semver-breaking compiler outputs, support windows, and deprecation rules | fixture | `laws/L17-semver-policy` | M6 |
| L18 | vulnerability reporting, supported versions, and deployment security controls | `SECURITY.md` defines active supported versions, private vulnerability reporting, response SLAs, and documented `L8`/`L11` security boundaries | fixture | `laws/L18-security-policy` | M6 |
| L19 | documented public APIs and error/advisory codes in `spec/data/errors.json` | the VitePress documentation site builds cleanly with generated API reference and stable per-error-code URLs covering every code | fixture | `laws/L19-docs-site` | M6 |
| L20 | release artifacts, editor integrations, and browser Playground bundles | CI workflows enforce offline Playground E2E, VS Code `.vsix` packaging, cross-OS packed-tarball smoke checks across every subpath export in `spec/data/subpaths.json` and CLI, and release-tag conformance verification | fixture | `laws/L20-release-gates` | M6 |

---

## Semantic rules

Each rule is verified by fixtures run across the settings matrix (L9): the Evidence column records this per row, and the `laws` gate enforces it. Each row below summarizes the corresponding row in spec §7, which provides full detail.

| | Rule | Evidence | Check | Due |
| :-- | :-- | :-- | :-- | :-- |
| S1 | An order-dependent operation compiles only when its order is total within its partition; otherwise it fails with `E-ORDER`. | fixture | `semantics/S01` | M1A |
| S2 | Every sort emits explicit NULL placement, defaulting to NULLs last in both directions. NaN sorts adjacent to NULL on the side nearer finite values. A result without a total sort reports its order as arbitrary. | fixture | `semantics/S02` | M1A |
| S3 | NULL is the only missing-value marker, and NaN is a value. Reductions skip NULL; `min`, `max`, and `quantile` also ignore NaN (returning NaN only if no non-NaN value exists), while every other reduction treats NaN as a numeric value. `x.count()` counts non-NULL values; `count()` counts rows. | fixture | `semantics/S03` | M1A |
| S4 | Over zero rows, `count`, `nunique`, and `sum` return 0, `sumOrNull` returns NULL, and every other reduction kernel returns NULL, regardless of server settings or input nullability. | fixture | `semantics/S04` | M1A |
| S5 | NULL is a group key and forms a group, unless `dropNull` is set. All NaN values collapse into one group key, and −0 collapses into 0. | fixture | `semantics/S05` | M1A |
| S6 | A NULL join key matches nothing, unless `nullsEqual` is set and supported by the server. | fixture | `semantics/S06` | M1A |
| S7 | An inner or left join whose right side lacks uniqueness evidence for its join keys raises `A-FANOUT`. `ANY` strictness is never emitted implicitly. | fixture | `semantics/S07` | M1A |
| S8 | A scalar column from an unmatched side of an outer or as-of join is NULL if and only if no row matched, and a non-scalar composite column (`Array`, `Map`, `Tuple`, `JSON`) stays non-nullable with its empty/type-default value, under both values of `join_use_nulls`. | fixture | `semantics/S08` | M1A |
| S9 | Join keys merge into one column. Other duplicate column names receive the configured suffix on the right side. Any remaining name collision fails with `E-DUPCOL`. | fixture | `semantics/S09` | M1A |
| S10 | A row pick takes all attributes from a single row. Without uniqueness evidence, it remains deterministic via a fallback tie-break and raises `A-NONUNIQUE-ORDER`. | fixture | `semantics/S10` | M2 |
| S11 | Distinct counts and quantiles are exact by default unless `approx` is set. Approximate results flag their output column. | fixture | `semantics/S11` | M1A |
| S12 | Variance, standard deviation, and covariance are sample statistics by default. Fewer than `ddof + 1` values return NULL, as does a correlation over fewer than two pairs. | fixture | `semantics/S12` | M1A |
| S13 | Decimal addition, subtraction, and multiplication are exact or fail with an overflow error; with an operand wider than 128 bits, they can wrap. The `sum` of a decimal column up to 38 digits is exact or fails; wider decimal columns can wrap. Decimal division rounds half away from zero (or truncates) to the dividend's scale (or the divisor's scale when the dividend is an integer): it is exact or fails, except near the 76-digit limit where the result can be inaccurate. A zero divisor returns NULL, and a NULL operand returns NULL regardless of any underlying stored value. `mean` and `wavg` of decimals stay decimal. | fixture | `semantics/S13` | M1A |
| S14 | `/` always performs true division regardless of session settings. `floordiv` and `mod` return NULL on a zero divisor or when the quotient overflows the result type. `mean` of integers does not wrap. Mixing a signed operand with an unsigned operand of 64 bits or wider fails with `E-TYPE`. | fixture | `semantics/S14` | M1A |
| S15 | Temporal literals bind as typed UTC parameters. A timestamp string without a time-zone designator fails with `E-TYPE`. `inRange(from, to)` covers from ≤ t < to. Server-local time is never used. | fixture | `semantics/S15` | M1A for ranges |
| S15/buckets | Temporal literals bind as typed UTC parameters. A timestamp string without a time-zone designator fails with `E-TYPE`. `inRange(from, to)` covers from ≤ t < to. Server-local time is never used. | fixture | `semantics/S15/buckets` | M2 for buckets |
| S16 | Time buckets are left-closed, right-open, and left-labelled at every granularity. | fixture | `semantics/S16` | M2 |
| S17 | A time window covers (t − w, t] and includes every row that shares the order value (peers). Below `minPeriods`, the result is NULL. | fixture | `semantics/S17` | M2 |
| S18 | A filter before a window restricts the window's input. A filter after a window restricts only its output. | fixture | `semantics/S18` | M2 |
| S19 | `.str` operations are UTF-8 aware and `.bytes` operations are bytewise. Comparison and sorting are bytewise unless a collation is specified. | fixture | `semantics/S19` | M1A |
| S20 | An as-of join has exactly one inequality condition. The right side is deduplicated per (keys, time). `tolerance` applies after matching. | fixture | `semantics/S20` | M2 |
| S21 | A single scope applied to a composite of reductions defines one joint sample: the rows where every referenced input is non-NULL, unless `support` is `"perLeaf"`. | fixture | `semantics/S21` | M2 |
| S22 | Same as L6. | fixture | `laws/L06-completeness` | M1C |
| S22/overflow | Same as L6. | fixture | `laws/L06-completeness/overflow` | M3 |
| S23 | A JavaScript number paired with an integer column must be a safe integer within that column's range; paired with a decimal column, the operand must be a safe integer, a `bigint`, or decimal text. Any other value fails with `E-TYPE` at plan compile. | fixture | `semantics/S23` | M1A |
| S24 | Integer arithmetic follows ClickHouse's type-promotion rules. Any result of 64 bits or wider arrives as a `bigint`. | fixture | `semantics/S24` | M1A |
| S25 | A value outside a closed domain fails with `E-VALUE`. A value outside a declared list compiles with an advisory. An untyped parameter inherits the type and domain of the column it is paired with; a `search` parameter is always a `String`. | fixture | `semantics/S25` | M1A |
| S26 | Omitting an optional parameter removes every criterion referencing it from its enclosing `and`, `or`, or `not`, leaving everything else intact. `null` is never treated as an omission. A misplaced, inconsistent, or unused parameter fails with `E-PARAM`. | fixture | `semantics/S26` | M1A |
| S27 | Comparisons with NaN follow IEEE 754, and a literal or bound NaN in a comparison fails with `E-TYPE`. `isIn` is equivalent to an `or` of `eq` across its list: an empty list matches nothing (including NULL), and a zero matches both +0 and −0. Comparing a decimal with a float, or a `Date` with a `DateTime`, fails with `E-TYPE`. A decimal paired with an integer, or with a decimal of another scale when both have at most 38 digits, compares accurately on every server. | fixture | `semantics/S27` | M1A |

---

## Changing this file

1. Add a decision record in `decisions/` explaining the reason and evidence. The `spec lock` gate fails without one.
2. Update the corresponding check in the same pull request.
3. Adding or tightening a row may merge once all gates pass. Weakening or removing a row requires the repository owner's approval.
