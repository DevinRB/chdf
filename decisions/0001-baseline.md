# 0001: The v0.5 specification is the implementation baseline

2026-11-25 · accepted

**Context.** Draft v0.4 of the specification, its contracts and its type tests were reviewed by running them. The type tests did not compile on any supported compiler, 18 places disagreed between the three files, and 7 gaps blocked implementation. The review is `docs/history/v0.4-review.md`. It proposed sixteen changes, P-1 to P-16, and a corrected trio, v0.5.

**Decision.** `spec/spec.md`, `spec/contracts.ts` and `spec/contracts.test-d.ts` are v0.5 with P-1 to P-16 adopted, and they are the baseline that code is written against. `LAWS.md` is adopted with them and governs. The order of authority is: `LAWS.md`, then the contracts, then the spec's prose, then the code.

The positioning changes with it. The top of the spec leads with five commitments: ergonomic, performant, an auto-populated data model, analytics, and systemized insight. The dataframe lineage is kept where it explains a design choice (spec §5 and §7) and nowhere else.

**Evidence.** The v0.5 type tests compile on TypeScript 5.0.4, 5.4.5, 5.9.3, 6.0.3 and 7.0.2: 124 assertions and 61 rejections. `npm run gates` re-runs the oldest and the newest on every commit.

**Consequences.** The spec is amended only by a decision record in the same pull request, which the `spec lock` gate enforces. Any of P-1 to P-16 can be reopened by an issue and a new record. Every **[HYP]** in the spec is a claim awaiting an experiment (issues E1 to E11), not a fact.
