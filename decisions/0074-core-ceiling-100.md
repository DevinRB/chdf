# 0074: The owner raises the core's ceiling to 100 kB

2026-11-30 · accepted · issue #262 · the owner's ruling

**Context.** After the ranks (#261, decision 0073) the core was 74.3 kB gzip against the 75 000 B ceiling the owner set in decision 0056. Main before #261 was 73.4 kB. The window packages of this session added between 0.3 and 0.9 kB each, and the M2 packages still open (#259, #230, #232, #234, #239, #240, #243) each add members. Issue #262 said that the next one or two would pass the ceiling, that a ceiling moves only by a decision record, and gave three options: raise it to 90 kB, raise it to 80 kB and revisit at the end of M2, or keep it and split the entry point first (#40).

**Decision.** *The core's ceiling is 100 kB.* The owner, in the working session on 2026-11-30: "Raise ceiling to 100kb".
- `core.gzip.max` in `BUDGETS.md` is 100 000 B, and §3.2 says 100 KB.
- It is still a hypothesis, marked **[HYP M1]**. The record that closes M1A and the measurement of the complete core at M1B set it again, and either may split the entry point instead.
- No split is made now. Issue #40 still holds the measurement and the split decision.

**Evidence.**

- The words quoted are the owner's, in the working session, answering issue #262.
- The `size` gate measured the core at 74.3 kB gzip on `main` at a315958, pinned at 69.9 kB. The pin is not moved here. Its margin is 10 %, so it binds at about 76.9 kB, before the new ceiling: the package that passes it re-pins with `npm run budgets -- --pin` and says why in its pull request, as `AGENTS.md` asks.

**Consequences.** The rest of M2 fits under the ceiling at the rate measured. What would reopen this:
- the core passing 100 kB before M1B;
- a console or a page for which the import's size matters more than one more import, which would ask for the split of issue #40.
