# 0084: The owner raises the core's ceiling to 130 kB

2026-12-01 · accepted · issue #283 · the owner's ruling

**Context.** After M2 Wave 1 (`SYN1` #265, `SYN2` #266, `SYN3` #267/#168, `A18` #240, `PERF1` #268) and M4 thin slice (`SEAL1` #285, `chdf/sealed` + `chdf/seal` + `chdf` CLI in their own entry points with 0 B added to `core`), `core.gzip` measured **99 913 B** (`99.9 kB`) against the **100 000 B** ceiling the owner set in decision 0074 — leaving 87 B of headroom. Optional subsystems (`chdf/guide`, `chdf/source`, `chdf/arrow`, `chdf/model`, `chdf/sealed`) already live in dedicated entry points. What remains for the core entry point is the M3 thin slice (`M3-SLICE` #284: client LRU memory cache, pre-flight & server cost guard, `Frame.values()`, `Frame.describe()`, ~3–4 kB gz) and M2 Wave 2 (`resample`, `roll` over time, `shift`/`diff`/`pctChange`/`latestBy`, `asofJoin`, `union`, `full` join, `limitBy`, `dt.*`, `checkCausal`, ~8–12 kB gz). Issue #283 asked the owner whether to raise `core.gzip.max` to 130 kB or split live wire/connection runtime (`connect`, `transport`, `rowbinary`, `result`, `probe`) out of root `chdf` into `chdf/connect`.

**Decision.** *The core's ceiling is 130 kB.* The owner, in the working session on 2026-12-01: "(Recommended) Raise core.gzip.max ceiling from 100 kB to 130 kB in BUDGETS.md (record decision 0084, keep single-import chdf, and immediately proceed to M3-SLICE #284)".
- `core.gzip.max` in `BUDGETS.md` is **130 000 B**, and `spec/spec.md` §3.2 says **130 KB**.
- `connect()` and the core runtime remain single-import in root `chdf` (no breaking entry-point split); browser/edge deployments needing a minimal runtime use the compiler-free `chdf/sealed` entry point (`16.2 kB` gzip, decision 0083).
- It remains a hypothesis marked **[HYP M1]** while the remaining M2/M3 core packages land; issue #40 still records the optional future split trade-off.

**Evidence.**

- The words quoted are the owner's, in the working session, answering issue #283.
- `size` measured `core.gzip` at `99 913 B` (`99.9 kB`) on `main` at `78a15f0`, pinned at `94 927 B` (`94.9 kB`). The pin itself is not moved here; the first package that passes the 10 % margin (~104.4 kB) re-pins with `npm run budgets -- --pin` and documents the delta in its pull request.

**Consequences.**

- `M3-SLICE` (#284) and M2 Wave 2 are unblocked and fit comfortably under the 130 kB ceiling while keeping single-import `chdf` ergonomic and zero-dependency.
- What would reopen this: `core.gzip` approaching 130 kB before M2/M3 complete, or a deployment profile that needs offline-only core without `connect()` and cannot use `chdf/sealed`.
