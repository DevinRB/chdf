# 0096: Plain technical English prose in `LAWS.md`, `spec/spec.md`, `spec/data/`, and `chdf/guide`

2026-12-02 · accepted · owner-requested prose clarity pass

## Context

`LAWS.md`, `spec/spec.md`, `spec/data/errors.json`, `spec/data/verbs.json`, and `src/guide.ts` had accumulated awkward, overly literary, and affected prose phrasing (such as "beside", "leaves the type", "says nothing of", "whoever is failing a check is the wrong party to relax it", missing verb in S12, and dense unbroken paragraphs in §7, §8.1, §10, §15, and §17). In addition, a few factual status notes in `spec/spec.md` lagged behind decisions 0084–0095 (citing the superseded 130 KB core ceiling from decision 0084 instead of the 256 KB ceiling from decision 0095, and describing `chdf/packs/exact`, `direct` transport, and frame terminals as unbuilt).

The repository owner requested a full rewrite of these documents into plain, direct, well-structured technical English with strictly zero semantic changes.

## Decisions

### 1. Zero-semantic-change prose rewrite
Rewrite `LAWS.md`, `spec/spec.md`, `spec/data/errors.json`, `spec/data/verbs.json`, and `src/guide.ts` into plain, direct, scannable technical English while holding every normative guarantee unchanged:
- No law (`L1`–`L15`), semantic rule (`S1`–`S27`), evidence level, check target, or due milestone in `LAWS.md` is weakened, removed, or semantically altered. Split-milestone rows continue to repeat their base row statements verbatim.
- No error code, advisory code, verb role-propagation semantics (`clocks`/`measures`), AST contract, or compiler invariant changes.
- Dense walls of text in `spec/spec.md` (§6.1, §7, §8.1, §10, §15, §17) are restructured into concise sentences, categorized bullets, and clear sub-labels.

### 2. Factual sync with decisions 0084–0095
Bring stale status descriptions in `spec/spec.md` into alignment with already-accepted decisions and implemented packages:
- Update §3.2 core bundle ceiling from 130 KB to 256 KB (decision 0095) and reflect that `chdf/packs/ts`, `chdf/packs/exact`, and `chdf/local` are built and tracked in `BUDGETS.md`.
- Update §5.3 notes on `roll` over time (decision 0087) and decimal `pctChange` (implemented via exact decimal difference cast to `Float64`).
- Update §17 to reflect that `chdf/packs/exact` is available as an optional entry point and remove the obsolete note describing `direct` transport and terminals as unbuilt M1C work.

## Consequences

- `spec/data/fixes.json` and `spec/data/rules.json` are regenerated from the updated `spec/data/errors.json` and `LAWS.md` via `node tools/data.ts --write`.
- Coupled test assertions referencing updated fix strings, guide text, and the `verbs.json` role-text hash in `test/roles.test.ts` are updated to match the rewritten prose (with zero changes to the role oracle in `test/roles.ts`).
- `xref`, `spec lock`, `laws`, `guide`, `budgets`, and all normative data checks remain green.
