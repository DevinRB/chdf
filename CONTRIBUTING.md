# Contributing to chdf

This guide summarizes the rules and checks for contributing to `chdf`. For the full step-by-step development workflow used by both humans and coding agents, see [`AGENTS.md`](AGENTS.md).

## Authority hierarchy

When two sources disagree, the higher source governs and the lower source has a defect:

1. [`LAWS.md`](LAWS.md) — project invariants and semantic rules
2. [`spec/contracts.ts`](spec/contracts.ts) — public TypeScript API surface
3. [`spec/spec.md`](spec/spec.md) — specification prose and normative tables in [`spec/data/`](spec/data/)
4. `src/` — library implementation

## Specification lock and owner approvals

- Changes to `spec/spec.md`, `spec/contracts.ts`, `spec/expr.ebnf`, `spec/source.ebnf`, or `LAWS.md` require an accompanying architecture decision record in [`decisions/`](decisions/) in the same pull request (enforced by the `spec lock` gate).
- Weakening or removing a law in [`LAWS.md`](LAWS.md), changing a hard ceiling in [`BUDGETS.md`](BUDGETS.md), or altering reviewed expected outputs under [`fixtures/`](fixtures/) requires repository owner (`@DevinRB`) approval.
- Never weaken a test, rejection expectation, or golden file to get a check green; fix the underlying code instead.

## Engineering constraints

- **Zero runtime dependencies in core.** The `chdf` core entry point has no runtime dependencies (enforced by the `size` gate).
- **Contracts match exports.** Public runtime exports across the core entry points (`@chdf/chdf`, `@chdf/chdf/sealed`, `@chdf/chdf/arrow`, `@chdf/chdf/seal`, `@chdf/chdf/guide`) must match [`spec/contracts.ts`](spec/contracts.ts), and all 15 optional subpaths (`@chdf/chdf/guide/packs`, `@chdf/chdf/packs/qf`, `@chdf/chdf/packs/macro`, `@chdf/chdf/packs/futures`, `@chdf/chdf/packs/otel`, `@chdf/chdf/packs/analytics`, `@chdf/chdf/packs/genai`, `@chdf/chdf/packs/ops`, `@chdf/chdf/ts-plugin`, `@chdf/chdf/chdb`, `@chdf/chdf/sources`, `@chdf/chdf/io`, `@chdf/chdf/mcp`, `@chdf/chdf/ddl`, `@chdf/chdf/react`) must match their emitted `.d.ts` declarations in [`tools/build.ts`](tools/build.ts) (20 entry points total). Unimplemented specified behavior must throw `E-CAPABILITY` via `notYet()`.
- **Pure synchronous APIs (`L10`).** Functions that do not return a `Promise` must not access the network, clock, randomness, or storage.
- **No SQL splicing (`L8`).** Parameterize every value and quote every identifier.
- **Verify SQL lowerings against ClickHouse.** Pin every lowering in `test/engine.test.ts` and, when SQL output changes, verify against both ClickHouse 26.8 LTS and latest containers across server settings profiles (see [`AGENTS.md`](AGENTS.md)).
- **Law-tagged tests.** Test titles must name their covered law or semantic rule IDs and evidence level (for example, `L8 [property]: …` or `S3 [fixture]: …`) so the `laws` gate can verify coverage.

## Local checks before opening a pull request

Requires Node 22.18 or later.

```bash
npm ci
npm run gates
```

`npm run gates` runs the spec lock, TypeScript type checks, contract checks against both TypeScript 5.0 (floor) and TypeScript 7.0 (current), rejection message checks, spec cross-references, bundle-size and type-cost budgets, the full test suite (against embedded `chdb`), and the `laws` gate.

When changing `src/`, `spec/contracts.ts`, `examples/`, `site/`, or `demo/`, also build the release bundles and verify examples, docs, and the interactive Playground SPA:

```bash
npm run build
npm run check:examples
npm run docs:build
npm --prefix demo ci
npm run check:demo
```

If golden outputs or bundle measurements changed intentionally, regenerate them (`npm run golden`, `npm run budgets -- --pin`), inspect the diff carefully, and explain the reason in the pull request description.

## Community and governance

- **Code of Conduct:** Participation in this project is governed by [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- **Governance:** See [`GOVERNANCE.md`](GOVERNANCE.md) for maintainer stewardship, spec-lock ADR rules, and the `kind:decision` process.
- **Questions & ideas:** Use [GitHub Discussions](https://github.com/DevinRB/chdf/discussions) for questions and usage help.
- **Security issues:** Report vulnerabilities privately via [GitHub Security Advisories](https://github.com/DevinRB/chdf/security/advisories/new); see [`SECURITY.md`](SECURITY.md).

## License

All contributions are licensed under the Apache License, Version 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

