# LAWS.md

**Status: adopted.** Transcribed from `spec/spec.md` §2 and §7 and adopted with the baseline by decision 0001 on 2026-11-25. This file governs: where a row here and the spec disagree, that is a defect in the spec.

**When a check fails, the code changes, never the law.** Code and checks may be written by anyone, an agent included. A row may be added or tightened by a decision record. A row is weakened or removed only with the repository owner's approval, because whoever is failing a check is the wrong party to relax it.

**How to read a row.** Each law is a quantified statement, the strength of the evidence behind it, the check that provides that evidence, and the milestone by which the check must exist. A check id names tests, and a test says in its name which laws or rules it covers and the evidence it gives: `L1 [fixture]: …`, `S3, S11 [fixture]: …`, `L15 [property]: …`. The `laws` gate (`tools/laws.ts`, spec §14) resolves `laws/L01-explicit-execution` to the tests that name L1 and `semantics/S03` to those that name S3. Only a test that ran and passed in the same gate run counts, and only at the evidence it declares: a row recorded as `property` is not met by a `[fixture]` test, and a row recorded as `property, fixture` needs one of each. The gate prints one line per row.

| Evidence | Means |
| :-- | :-- |
| proof | Machine-checked. None yet (spec O-18) |
| property | Checked over generated inputs, with shrinking |
| fixture | Checked over pinned cases whose expected values a person reviewed |
| review | Read by a person. No law may rest on this alone |

**What `fixture` means until the reviewed fixtures exist.** A temporary reading, ruled by the owner on 2026-11-26 (decision 0024). The definition in the table stands. The fixtures it has in mind are the fixture databases of issue #4 (B4), which do not exist yet. Until they exist and the owner has read them, `[fixture]` on a test means a pinned case, reviewed in a merged pull request. When B4's fixtures exist, the laws they cover move onto fixtures the owner has read, and a decision record removes this paragraph.

**When a row is due.** `Due M1A` means: checked before M1A is called done. Which milestones are done is recorded in one place, the next line.

**Last milestone closed: none.**

A milestone is closed by changing that line to name it, and in no other way. This file is under the spec lock, so that takes a decision record. The `laws` gate fails while any row due at or before the milestone named there is not checked at its recorded evidence: a milestone cannot be recorded as closed before its laws have checks. Milestones close in the order of the roadmap (spec §15): M0, M1A, M1B, M1C, M2, M3, M4, M5. `none` means that M0 is in progress and no row is due yet. `node tools/laws.ts --at M1A` lists what closing M1A needs.

**A check that falls due in two parts is two rows.** The first carries the law's id, and is the law everywhere but in the part the second names. The second repeats the statement word for word, and names the part in its id, its check and its due cell: `L8/wire`. It is met only by tests that name it, `L8/wire [property]: …`. A test that names `L8` says nothing of `L8/wire`.

**A check, once passing, stays.** The rows that are checked are pinned in `tools/laws-checked.txt`. The gate fails when a pinned row is no longer checked at its recorded evidence, whether or not it is due yet.

---

## Laws

| | For all … | … it holds that | Evidence | Check | Due |
| :-- | :-- | :-- | :-- | :-- | :-- |
| L1 | frames `f` and expressions that are not a named terminal | no request is made, and `await f` resolves to `f` | fixture | `laws/L01-explicit-execution` | M1A |
| L2 | catalog and column namespaces `N` | `N` is frozen, has a null prototype and holds own data properties only; no verb, accessor or pack name is a property of `N` | fixture | `laws/L02-pure-namespaces` | M1A |
| L3 | plans `p` | the rows of `p` compiled with rewrites equal the rows compiled without them | property | `laws/L03-rewrites-preserve` | M1A |
| L4 | plans `p` and codecs `a`, `b` | the table under `a` equals the table under `b`: same columns in name, order and type text, same row count, same value in every cell | property | `laws/L04-codec-transparency` | M1C |
| L5 | values `v` of a type that is not a float | `v` arrives exactly, and never passes through an IEEE double | fixture | `laws/L05-lossless-numerics` | M1C |
| L6 | results `t` | `t.meta.complete` is `true` only if the server could not have truncated silently | fixture | `laws/L06-completeness` | M1C for the truncation probe |
| L6/overflow | results `t` | `t.meta.complete` is `true` only if the server could not have truncated silently | fixture | `laws/L06-completeness/overflow` | M3 for the overflow matrix |
| L7 | plans with an order-dependent node `n` | the plan compiles only if the order of `n` is total (spec §8.4) | fixture | `laws/L07-total-order` | M1A |
| L8 | values, identifiers and type strings that reach the server | a value travels as a bound parameter; an identifier is from the catalog or passes the grammar, and is quoted; a type string passes the type grammar; raw SQL occurs only in marked nodes | property | `laws/L08-no-splices` | M1A |
| L8/wire | values, identifiers and type strings that reach the server | a value travels as a bound parameter; an identifier is from the catalog or passes the grammar, and is quoted; a type string passes the type grammar; raw SQL occurs only in marked nodes | property | `laws/L08-no-splices/wire` | M1C on the wire |
| L9 | fixtures `x` and settings profiles `s` in the matrix | the result of `x` under `s` is the result of `x` | fixture | `laws/L09-setting-independence` | M1A |
| L10 | public functions that do not return a Promise | they complete with `fetch`, `Date.now`, `Math.random`, timers and storage removed | fixture | `laws/L10-pure-builders` | M1A |
| L11 | plans that arrive from outside the running program | the plan is validated against the closed node set and never executed on arrival; nothing derived in it is trusted; safe mode refuses raw SQL and functions outside the allow-list | fixture | `laws/L11-explicit-authority` | M1A |
| L12 | verbs `v` and role sets `R` of their input | the roles of the output are those `verbs.json` gives for `v`, and every role of `R` that is not preserved is reported as dropped | property | `laws/L12-roles-closed` | M1A |
| L12/time | verbs `v` and role sets `R` of their input | the roles of the output are those `verbs.json` gives for `v`, and every role of `R` that is not preserved is reported as dropped | property | `laws/L12-roles-closed/time` | M2 for the time verbs |
| L13 | plans of `n` nodes | compiling is a fixed number of passes and takes time linear in `n`; a plan over the node or depth limit is refused | property, fixture | `laws/L13-bounded` | M1A |
| L14 | literals and bound values `x` beside a column `c` | outside a closed domain, `x` does not compile; outside a declared list, or an observed list that was complete, it compiles with an advisory; nothing observed enters a plan, a result schema or a manifest; every value list carries its standing, completeness, read time and identity | property, fixture | `laws/L14-known-values` | M1A |
| L14/observed | literals and bound values `x` beside a column `c` | outside a closed domain, `x` does not compile; outside a declared list, or an observed list that was complete, it compiles with an advisory; nothing observed enters a plan, a result schema or a manifest; every value list carries its standing, completeness, read time and identity | property, fixture | `laws/L14-known-values/observed` | M3 for observed lists |
| L15 | plans, catalog facts, bindings, capability sets, codecs, instants and compiler versions | `sql()` is a function of those seven and nothing else; equal inputs give byte-identical `sql`, `wireSql`, `params` and `settings` | property, fixture | `laws/L15-compile-is-a-function` | M1A |

---

## Semantic rules

Each has fixtures, run across the settings matrix (L9): the Evidence column says so row by row, and the gate reads the column. A row here is shorter than its row in spec §7, which gives the detail.

| | Rule | Evidence | Check | Due |
| :-- | :-- | :-- | :-- | :-- |
| S1 | An order-dependent operation compiles only when its order is total within its partition; otherwise `E-ORDER`. | fixture | `semantics/S01` | M1A |
| S2 | Every sort emits explicit NULL placement, last by default in both directions. NaN sorts beside NULL, nearer the values. A result with no total sort says its order is arbitrary. | fixture | `semantics/S02` | M1A |
| S3 | NULL is the only missing marker and NaN is a value. Reductions skip NULL; `min`, `max` and `quantile` also pass over NaN, and every other reduction takes it as the value it is. `x.count()` counts non-NULL values; `count()` counts rows. | fixture | `semantics/S03` | M1A |
| S4 | Over no rows, `count`, `nunique` and `sum` are 0, `sumOrNull` is NULL, and every other kernel is NULL, whatever the server's settings and the input's nullability. | fixture | `semantics/S04` | M1A |
| S5 | NULL is a group key and forms a group, unless `dropNull` is set. Every NaN is one key, and −0 is the key 0. | fixture | `semantics/S05` | M1A |
| S6 | A NULL join key matches nothing, unless `nullsEqual` is set and the server supports it. | fixture | `semantics/S06` | M1A |
| S7 | An inner or left join whose right side has no uniqueness evidence for its keys raises `A-FANOUT`. `ANY` strictness is never emitted implicitly. | fixture | `semantics/S07` | M1A |
| S8 | A right-side column of an outer or as-of join is NULL exactly when no right row matched, under both values of `join_use_nulls`. | fixture | `semantics/S08` | M1A |
| S9 | Join keys merge. Another duplicate name takes the suffix on the right side. A collision that survives is `E-DUPCOL`. | fixture | `semantics/S09` | M1A |
| S10 | A row pick takes every attribute from one row. Without uniqueness evidence it is still deterministic, and raises `A-NONUNIQUE-ORDER`. | fixture | `semantics/S10` | M2 |
| S11 | Distinct counts and quantiles are exact unless `approx` is set. An approximate result marks its column. | fixture | `semantics/S11` | M1A |
| S12 | Variance, standard deviation and covariance are sample statistics by default. Fewer than ddof + 1 values give NULL, and a correlation of fewer than two pairs. | fixture | `semantics/S12` | M1A |
| S13 | Decimal addition, subtraction and multiplication are exact, or the query fails; with an operand of more than 128 bits they can wrap. The `sum` of a decimal column of up to 38 digits is exact or the query fails; of a wider column it can wrap. A decimal quotient is rounded half away from zero, or truncated, at the places of its dividend, or of its divisor where the dividend is an integer: exact, or the query fails, and at the end of 76 digits it can be wrong. A zero divisor gives NULL, and a NULL operand gives NULL whatever is stored under it. `mean` and `wavg` of a decimal stay decimal. | fixture | `semantics/S13` | M1A |
| S14 | `/` is true division whatever the session says. `floordiv` and `mod` give NULL on a zero divisor, and where the quotient leaves the type. `mean` of integers does not wrap. A signed operand beside an unsigned one of 64 bits or more is `E-TYPE`. | fixture | `semantics/S14` | M1A |
| S15 | A literal binds as a typed UTC parameter. A timestamp string with no zone designator is `E-TYPE`. `inRange(from, to)` covers from ≤ t < to. Server-local time is never used. | fixture | `semantics/S15` | M1A for ranges |
| S15/buckets | A literal binds as a typed UTC parameter. A timestamp string with no zone designator is `E-TYPE`. `inRange(from, to)` covers from ≤ t < to. Server-local time is never used. | fixture | `semantics/S15/buckets` | M2 for buckets |
| S16 | Buckets are left-closed, right-open and left-labelled at every grain. | fixture | `semantics/S16` | M2 |
| S17 | A time window covers (t − w, t] and includes every row that shares the order value. Below `minPeriods` the result is NULL. | fixture | `semantics/S17` | M2 |
| S18 | A filter before a window restricts its input. A filter after it restricts output only. | fixture | `semantics/S18` | M2 |
| S19 | `.str` is UTF-8 aware and `.bytes` is byte-wise. Comparison and sorting are bytewise unless a collation is given. | fixture | `semantics/S19` | M1A |
| S20 | An as-of join has exactly one inequality. The right side is de-duplicated per keys and time. `tolerance` applies after the match. | fixture | `semantics/S20` | M2 |
| S21 | One scope over a composite of reductions defines one sample: the rows where every input is non-NULL, unless `support` is `"perLeaf"`. | fixture | `semantics/S21` | M2 |
| S22 | As L6. | fixture | `laws/L06-completeness` | M1C |
| S22/overflow | As L6. | fixture | `laws/L06-completeness/overflow` | M3 |
| S23 | A JavaScript number beside an integer column is a safe integer in range; beside a decimal column it is a safe integer, a `bigint` or decimal text. Anything else is `E-TYPE` at plan compile. | fixture | `semantics/S23` | M1A |
| S24 | Integer arithmetic follows the server's promotion. A result of 64 bits or more arrives as a `bigint`. | fixture | `semantics/S24` | M1A |
| S25 | A value outside a closed domain is `E-VALUE`. Outside a declared list it compiles with an advisory. An untyped parameter takes the type and domain of the column beside it; a `search` parameter is a `String`. | fixture | `semantics/S25` | M1A |
| S26 | Omitting an optional parameter removes every criterion that mentions it from its `and`, `or` or `not`, and nothing else. `null` is never an omission. A misplaced, inconsistent or unused parameter is `E-PARAM`. | fixture | `semantics/S26` | M1A |
| S27 | Comparisons with NaN follow IEEE 754, and a NaN written or bound in one is `E-TYPE`. `isIn` is the `or` of `eq` over its list: the empty list holds nothing, NULL included, and a zero in it is both zeros. A decimal does not compare with a float, nor a `Date` with a `DateTime`: `E-TYPE`. A decimal beside an integer, and beside a decimal of other places where both have at most 38 digits, compares exactly on every server. | fixture | `semantics/S27` | M1A |

---

## Changing this file

1. Write a decision record in `decisions/` with the reason and the evidence. The `spec lock` gate fails without one.
2. The check changes in the same pull request.
3. Adding or tightening a row merges on green gates. Weakening or removing one waits for the repository owner's approval.
