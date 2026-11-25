# 0004: Toolchain and process

2026-11-25 · accepted

**Context.** The project is built mostly by agents, in short sessions, with one owner. What slows that down is anything a session has to set up, wait for, or keep in step by hand. The plan in `docs/history/implementation-plan.md` assumed a server matrix in containers on every pull request and a board kept by people.

**Decision: toolchain.**

| | Choice | Why |
| :-- | :-- | :-- |
| Runtime | Node 22.18 or later, running TypeScript directly | No build step and no source maps. `erasableSyntaxOnly` keeps the source to what Node can strip |
| Tests | `node:test` | Nothing to install or configure |
| Compiler | TypeScript 7 for the project; 5.0 as the floor for the public types | The contracts are what users compile. The floor is checked on every commit |
| Semantics | `chdb`, a ClickHouse in the test process | "Does this SQL mean what we say" is answered on every commit in under two seconds, with no server |
| Size | esbuild, in the `size` gate | A number per commit |
| Lint | `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals` | The compiler is the linter. No second tool |
| Format | None | A formatter is a second tool and a second gate. Reopen when a diff is hard to read because of layout |

**Decision: process.**

1. **Issues are the plan.** A work package is an issue with acceptance criteria and a `Needs: #n` line. An issue is ready when everything it needs is closed. Milestones group them. The project board mirrors them with GitHub's built-in workflows and needs no upkeep.
2. **One command.** `npm run gates` is every check. CI runs exactly that, on Node 22 and 24.
3. **One pull request per issue**, squash-merged when the gates are green.
4. **The spec is locked.** A change to `spec/spec.md`, `spec/contracts.ts` or `LAWS.md` needs a decision record in the same pull request.
5. **Who approves what.** Adding to or tightening what the project promises merges on green gates, and the owner is asked to review it (CODEOWNERS). Weakening or removing a law or a semantic rule, the expected values under `fixtures/`, the licence, and anything that makes the project public wait for the owner.
6. **The tool reports on itself.** Decision 0005.

**Evidence.** The gates take about five seconds on two cores: type-check, the contract type tests on two compilers, 61 pinned rejections, the cross-reference, the tests on the engine, and the size check.

**Consequences.** The embedded engine is one ClickHouse version. Other versions and the settings profiles of spec §14 run nightly on real servers once issue B3 lands, and until then "works on 26.11" is all the tests claim. `chdb` ships Linux and macOS binaries only, so development on Windows needs WSL. Nothing here is a run-time dependency of chdf.
