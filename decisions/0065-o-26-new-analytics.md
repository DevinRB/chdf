# 0065: O-26, the analytics that need a new node

2026-11-29 · accepted · ruled by the owner · issue #238 · written up in #46

**Context.** O-26 was for M2: should analytics that need a new node or kernel be added, or left to `fn`, `sql()` and packs? Each added node is public surface, and a cell of the conformance matrix, for good.

**Decision.** The owner took the recommendation ("As recommended").

| Analytic | Decision | Where |
| :-- | :-- | :-- |
| top-N per group | a verb, `limitBy(n, { by })`, written `LIMIT n BY`, which keeps the frame's order (S1) | a package of M2 (#243) |
| `rowNumber`, `rank`, `denseRank` | window kernels under `over`, which need a total order (S1) that chdf can check and `aggFn` cannot | T3 (#231) |
| full outer joins | `how: "full"`, with the S8 sentinel on both sides | a package of M2 (#244) |
| right outer joins | not added: it is `left` with the sides swapped | |
| sampling | left to `sql()`: `SAMPLE` needs a table with a sampling key, and its rows are not a function of the plan alone | |

**Consequences.**

- §16 records O-26 as decided, and the open table no longer lists it.
- The contracts and the spec's tables (`verbs.json`, the reduction cells) take each addition in the package that builds it, by that package's decision record. This record decides only that they are added.
