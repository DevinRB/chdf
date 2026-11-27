# 0038: Two things the server does are named in §17 as limits: a flat chain of equalities read as IN, and the pass on redundant comparisons

2026-11-27 · accepted · issues #130 and #136

**Context.** §17 says that every guarantee is about chdf's contract on the tested servers, and that a server defect is outside it. Two behaviours were found while measuring for decisions 0032 and 0036, each has an issue, and each issue asks that §17 name it, so that a reader who meets one knows it is known and whose it is.

**Decision.** §17 gains two lines.

1. *A flat chain of three or more equalities on one column is rewritten into `IN`* (#130). The server's `IN` tells 0 from −0 where `=` does not, so `a = -0. OR a = 1 OR a = 2` misses a 0. chdf writes every `or` as two operands in parentheses, and the server does not rewrite that, so no compiled query is affected. SQL written by hand is.
2. *The pass on redundant comparisons* (#136), `optimize_redundant_comparisons`, on by default from 26.11. On a `LowCardinality` key, a comparison beside one it implies (`key = a AND key <= b`) loses the key, and every granule is read. The pass does not see a comparison behind a presence flag, so a query that carries flags can read more than the same query written without them, and still be right.

Neither is lowered around. An identity that may not change settings cannot turn either off, and the second is the server's reading of what the user wrote.

**Evidence.**

- The first: `test/engine.test.ts`, "S27 [fixture]: a chain of equalities as chdf writes it is not rewritten to IN, which would tell -0 from 0 (#130)", which pins both halves: the chain as chdf writes it finds the 0, and the same three equalities written flat lose it. It passed on the 26.8 baseline and on the newest release in the conformance matrix (decision 0036). Experiment E12 measured the flat chain on the embedded engine, `play.clickhouse.com` and the Cloud service, and with the rewrite turned off on the two whose identity may change a setting, where the chain finds the 0 again.
- The second: experiment E14 (`experiments/E14/`). On the embedded engine all 64 granules are read where 2 are selected with the pass off; on `play.clickhouse.com` all 1 413 760 where 318 013 are. The Cloud service did not show it. `test/engine.test.ts` turns the pass off for both queries where it compares what a flagged query and its specialised query read (decision 0032).

**What this replaces.** In issue #130, the line that asks for an entry in `KNOWN` of `test/differential.ts`: decision 0036 found that no plan chdf writes shows the defect, so there is no case to pin there, and the engine test above holds it. Nothing a record decided.

**Consequences.**

- The two issues stay open for one thing each: whether the owner wants the behaviour reported to ClickHouse.
- If a later server stops doing either, the line of §17 goes, with the control in the engine test that pins it.
