# 0003: One package with entry points

2026-11-25 · accepted

**Context.** The drafts split the library into `@chframe/core`, `@chframe/arrow`, `@chframe/local` and others. Separate packages buy independent versions, and cost a monorepo, a release train and a version matrix users must get right.

**Decision.** One package, `chdf`, with one entry point per row of spec §3.2: `chdf`, `chdf/arrow`, `chdf/local`, `chdf/sealed`, `chdf/console`, `chdf/packs/ts` and so on. Each entry point is tree-shaken on its own and has its own size budget, checked by the `size` gate.

**Consequences.** One version, one install, one lockfile, no workspace tooling. The core entry point has no run-time dependencies, and the `size` gate fails if `package.json` gains one. A dependency an entry point needs (Flechette for `chdf/arrow`) is bundled into that entry point and counted in its budget. If an entry point ever needs a release cadence of its own, that reopens this.
