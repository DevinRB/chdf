# Decisions

One file per decision, numbered in order, never edited after it is accepted. A later decision replaces an earlier one by saying so.

A decision record is required whenever `spec/spec.md`, `spec/contracts.ts` or `LAWS.md` changes: the `spec lock` gate fails without one. Experiments end in one. Anything else worth explaining to the next person may have one.

```
# NNNN: The decision, as a sentence

2026-11-25 · accepted · issue #N

**Context.** What forced a choice.
**Decision.** What was chosen.
**Evidence.** What was measured or run, and where it lives.
**Consequences.** What this makes easy, what it makes hard, and what would reopen it.
```
