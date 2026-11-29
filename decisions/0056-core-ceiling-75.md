# 0056: The owner raises the core's ceiling to 75 kB

2026-11-29 · accepted · issue #206 · the owner's ruling

**Context.** After the escape hatches (issue #188, decision 0055), the core was 58.5 kB gzip against the 60 000 B ceiling the owner set in decision 0043. It had 186 of its 250 members built. A14 added about 2.5 kB and A16 about 1.9 kB. Issue #206 said that the next package, A17 (#192) or the `expr` parser (#38), would pass the ceiling, and that a ceiling moves only by a decision record. It gave three options:
- split the entry point, moving `info()` out first;
- raise the ceiling;
- trim the texts of refusals.

**Decision.** *The core's ceiling is 75 kB.* The owner, in the working session on 2026-11-29: "Raise the ceiling to 75kb".
- `core.gzip.max` in `BUDGETS.md` is 75 000 B, and §3.2 says 75 KB.
- It is still a hypothesis, marked **[HYP M1]**. The record that closes M1A and the measurement of the complete core at M1B set it again, and either may split the entry point instead.
- No split is made now. Issue #40 still holds the measurement and the split decision.

**Evidence.**

- The words quoted are the owner's, in the working session, answering issue #206.
- The `size` gate measured the core at 58.5 kB gzip on `main` at 6ae7995, pinned at 54.1 kB. The pin is not moved here: it moves when growth passes its margin.

**Consequences.** The packages left in M1A and the start of M1B fit under the ceiling as the core grows now, by about 2 kB a package. What would reopen this:
- the core passing 75 kB before M1B;
- a console or a page for which the import's size matters more than one more import, which would ask for the split of issue #40.
