# 0008: The licence is Apache-2.0

2026-11-25 · accepted · issue #8 · decided by the owner (@DevinRB)

**Context.** Nothing can be opened, published or contributed to without a licence, and the choice belongs to the owner (decision 0004).

**Decision.** chdf is licensed under the Apache License, Version 2.0. `LICENSE` at the root is the unmodified licence text, `NOTICE` carries the copyright line, and `package.json` names the licence. Source files carry no per-file header: the root files govern.

**Why this one.** It grants patent rights explicitly, which a permissive licence without a patent clause does not, and it is the licence of the things chdf sits beside: ClickHouse, chdb and TypeScript.

**Evidence.** `LICENSE` is the canonical text of <https://www.apache.org/licenses/LICENSE-2.0.txt>, unmodified: its SHA-256 is `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`. The development dependencies were read from their installed manifests on the day:

| Dependency | Licence | Shipped inside chdf |
| :-- | :-- | :-- |
| typescript (7.0 and the 5.0 floor) | Apache-2.0 | No |
| chdb | Apache-2.0 | No |
| esbuild | MIT | No |
| @types/node | MIT | No |

The core entry point has no run-time dependencies, so nothing third-party is distributed today.

**Consequences.** When an entry point bundles a dependency, that dependency's licence is checked against this one and its notice travels with the bundle, in the same pull request. The first such case is Flechette in `chdf/arrow`, which is BSD-3-Clause. The copyright line in `NOTICE` names "The chdf Authors"; the owner may replace it with a person or a company. Changing the licence later needs every contributor's agreement, so it is settled before the first outside contribution.
