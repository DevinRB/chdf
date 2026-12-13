# Governance

## Maintainer model and bus-factor transparency

`chdf` is maintained by [`@DevinRB`](https://github.com/DevinRB) under a benevolent-maintainer model during pre-1.0 development.

Because single-maintainer projects carry a bus-factor risk, `chdf` keeps all specifications, invariants, rationales, and verification checks inside the repository under the Apache-2.0 [`LICENSE`](LICENSE):

- Every invariant, public type, grammar, and normative table lives in [`LAWS.md`](LAWS.md) and [`spec/`](spec/).
- Every non-trivial design choice is recorded as an architecture decision record in [`decisions/`](decisions/).
- Every release gate runs deterministically via `npm run gates` ([`tools/gates.ts`](tools/gates.ts)).

## Specification-lock ADR governance

Changes follow a strict authority hierarchy:

1. [`LAWS.md`](LAWS.md) — project invariants and semantic rules
2. [`spec/contracts.ts`](spec/contracts.ts) — public TypeScript API surface
3. [`spec/spec.md`](spec/spec.md) and [`spec/data/`](spec/data/) — specification prose and normative tables
4. `src/` — library implementation

Modifying locked specification artifacts (`spec/spec.md`, `spec/contracts.ts`, `spec/expr.ebnf`, `spec/source.ebnf`, or `LAWS.md`) requires an accompanying ADR in [`decisions/`](decisions/) in the same pull request, enforced by the `spec lock` CI gate. Weakening a law, changing ceilings in [`BUDGETS.md`](BUDGETS.md), or modifying reviewed outputs under [`fixtures/`](fixtures/) requires owner (`@DevinRB`) approval, enforced via [`.github/CODEOWNERS`](.github/CODEOWNERS).

## Decision process

Architectural choices, ambiguous spec interactions, and unresolved open questions are opened as `kind:decision` issues (labelled `owner` when requiring owner sign-off). Once settled, the outcome is written to `decisions/NNNN-title.md` and milestone closures are recorded in [`LAWS.md`](LAWS.md).

## Pull requests and releases

- Pull requests target `main` and require the `gates` status check (and `CODEOWNERS` review where applicable).
- Release tags (`v*`) publish to npm with OIDC provenance through the protected `npm-release` GitHub environment ([`.github/workflows/release.yml`](.github/workflows/release.yml)).
- See [`CONTRIBUTING.md`](CONTRIBUTING.md), [`SECURITY.md`](SECURITY.md), and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) for contributor guidelines, vulnerability handling, and community standards.
